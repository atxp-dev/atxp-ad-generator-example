import express, { Request, Response } from 'express';
import cors from 'cors';
import bodyParser from 'body-parser';
import path from 'path';
import dotenv from 'dotenv';
import { sendSSEUpdate, addSSEClient, removeSSEClient, sendStageUpdate } from './stage';

// Import the ATXP client SDK and other needed packages
import { atxpClient, ATXPAccount } from '@atxp/client';
import { ConsoleLogger, LogLevel } from '@atxp/common';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateObject } from 'ai';
import { z } from 'zod';

// Load environment variables
dotenv.config();

// Create the Express app
const app = express();
const PORT = process.env.PORT || 3001;

// Read the ATXP_CONNECTION_STRING from the environment variables
const ATXP_CONNECTION_STRING = process.env.ATXP_CONNECTION_STRING;
if (!ATXP_CONNECTION_STRING) {
  throw new Error('ATXP_CONNECTION_STRING is not set');
}

// Create an ATXPAccount object using the ATXP_CONNECTION_STRING
const account = new ATXPAccount(ATXP_CONNECTION_STRING);

// Set up CORS and body parsing middleware
app.use(cors({
  origin: ['http://localhost:3000', 'http://localhost:3001'],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cache-Control']
}));
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Define the Ad interface that will be used to pass the results of the LLM andMCP calls to the frontend
interface Ad {
  id: number;
  adImageUrl: string;
  adTheme: string;
  adCopy: string;
  adAudienceTargeting: string;
  adImagePrompt: string;
  businessUrl: string;
  targetAudience: string;
  timestamp: string;
}

// In-memory storage for ads (in production, you should use a database)
let ads: Ad[] = [];

// Create a helper config object for the ATXP Image MCP Server
// See "Step 1" at https://docs.atxp.ai/client/guides/tutorial#set-up-the-connections-to-the-mcp-servers for more details.
const imageService = {
  mcpServer: 'https://image.mcp.atxp.ai/',
  createImageToolName: 'image_create_image',
  createImageAsyncToolName: 'image_create_image_async',
  getImageAsyncToolName: 'image_get_image_async',
  description: 'ATXP Image MCP server',
  getArguments: (prompt: string) => ({ prompt }),
  getResult: (result: any) => {
    const jsonResult = result.content[0].text;
    const parsed = JSON.parse(jsonResult);
    return { status: parsed.status, url: parsed.url };
  },
  getAsyncCreateResult: (result: any) => {
    const jsonResult = result.content[0].text;
    const parsed = JSON.parse(jsonResult);
    return { taskId: parsed.taskId };
  },
  getAsyncStatusResult: (result: any) => {
    const jsonResult = result.content[0].text;
    const parsed = JSON.parse(jsonResult);
    return { status: parsed.status, url: parsed.url };
  }
};

// Express API Routes
// GET URL route to fetch all previously created Ad objects
app.get('/api/ads', (req: Request, res: Response) => {
  res.json({ ads });
});

// POST URL route to create a new Ad object
app.post('/api/ads', async (req: Request, res: Response) => {
  const { businessUrl, targetAudience } = req.body as {
    businessUrl?: string;
    targetAudience?: string;
  };

  // Input validation
  if (!businessUrl || businessUrl.trim() === '') {
    return res.status(400).json({ error: 'Business URL is required' });
  }
  if (!targetAudience || targetAudience.trim() === '') {
    return res.status(400).json({ error: 'Target audience is required' });
  }

  const requestId = Date.now().toString();

  // The calls to `sendStageUpdate` are not required and are just nice-to-haves
  // for showing progress during long-running calls to MCP servers.
  // Remove these calls if you don't want to show progress updates in the frontend.
  sendStageUpdate(requestId, 'initializing', 'Starting process...', 'in-progress');

  // Create the object that will be updated with the results of the LLM and MCP calls and then passed to the frontend
  let newAd: Ad = {
    id: Date.now(),
    adImageUrl: '',
    adTheme: '',
    adCopy: '',
    adAudienceTargeting: '',
    adImagePrompt: '',
    businessUrl: businessUrl.trim(),
    targetAudience: targetAudience.trim(),
    timestamp: new Date().toISOString(),
  };

  let adTheme: {
    theme: string,
    copy: string,
    audience_targeting: string,
    image_prompt: string
  } = {theme: '', copy: '', audience_targeting: '', image_prompt: ''};

  // Send stage update for client creation
  sendStageUpdate(requestId, 'creating-clients', 'Initializing ATXP clients...', 'in-progress');

  // Create the ATXP LLM Gateway client
  // This allows us to pay per-token directly from the configured ATXP account for any OpenAI-compatible model.
  const atxp = createOpenAICompatible({
    name: 'atxp',
    apiKey: process.env.ATXP_CONNECTION_STRING || '',
    baseURL: 'https://llm.atxp.ai/v1',
  });

  try {
    sendStageUpdate(requestId, 'generating-ad-theme', 'Generating ad theme...', 'in-progress');

    // Define the schema for the ad theme
    const adThemeSchema = z.object({
      theme: z.string().describe('2-5 word ad theme description'),
      copy: z.string().describe('concise ad copy'),
      audience_targeting: z.string().describe('a list of subreddits that the ad will target'),
      image_prompt: z.string().describe('Descriptive prompt for an ad image in a 4:5 or 1:1 aspect ratio'),
    });
  
    // Define the model to use through the ATXP LLM Gateway client
    const modelId = process.env.ATXP_MODEL || 'gpt-4.1';

    // Define the prompt for the LLM to generate the ad theme
    const prompt = `You are a performance marketing strategist. Given a business website URL and a target audience description, create a high-converting ad theme grounded in brand/product benefits from the provided site.
    
    The image prompt should be something that will generate a bold, mobile-first static ad-style image in a square 1:1 aspect ratio that clearly features the brand, product, or service of the specified business. The overlay text should be in a bold, easy-to-read font that is easy to understand and read and communicates the ad theme. The style should be honest, transparent, and match the business's brand personality. Use Reddit-friendly visual cues (for example, clean design, some subtle nod to Reddit's community aesthetic-minimal distractions, strong focal point, etc.). Use the business's color palette, logo (if available), and visual style to create a cohesive image.

    The audience targeting should be a list of subreddits that the ad will target. The subreddits should be a comma-separated list of subreddit names. The subreddits should be relevant to the business and the target audience. The subreddits should be a list of subreddits that the target audience is likely to be interested in.
    Example: "r/politics, r/technology, r/science, r/business, r/finance, r/entertainment, r/sports, r/lifestyle, r/health, r/fitness, r/food, r/travel, r/animals, r/plants, r/cars, r/motorcycles, r/boats, r/airplanes, r/trucks, r/buses, r/trains, etc."

    Return the results as JSON matching this schema:
    {
      "theme": "string",
      "copy": "string",
      "audience_targeting": "string",
      "image_prompt": "string"
    }` + `\n\n` + `
    Business URL: ${businessUrl}
    Target audience: ${targetAudience}`;

    // Generate the ad theme using the specified LLM
    const { object } = await generateObject({
      model: atxp(modelId),
      output: 'object',
      schema: adThemeSchema,
      prompt,
    });

    adTheme = object;

    // Send stage update for ad theme generation completion
    sendStageUpdate(requestId, 'ad-theme-generated', `Generated ad theme: ${object.theme}`, 'completed');

    // Create the ATXP Image MCP Server client
    // This allows us to call the ATXP Image MCP Server tool to generate an ad image
    const imageClient = await atxpClient({
      mcpServer: imageService.mcpServer,
      account: account,
    });

    // Send stage update for just before the Image MCP tool call
    sendStageUpdate(requestId, 'calling-image-mcp-tool', 'Calling ATXP Image MCP tool...', 'in-progress');

    try {
      // Call the Image MCP tool to generate an ad image
      const asyncResult = await imageClient.callTool({
        name: imageService.createImageAsyncToolName,
        arguments: imageService.getArguments(`${adTheme.image_prompt}`),
      });

      const { taskId } = imageService.getAsyncCreateResult(asyncResult);
      sendStageUpdate(requestId, 'image-generation-started', `Image generation task ${taskId} started...`, 'in-progress');

      // Poll for completion
      let completed = false;
      while (!completed) {
        // Wait 5 seconds
        await new Promise(resolve => setTimeout(resolve, 5000));

        // Call the Image MCP tool to check the status of the image generation task        
        const statusResult = await imageClient.callTool({
            name: imageService.getImageAsyncToolName,
            arguments: { taskId },
        });
        const { status, url } = imageService.getAsyncStatusResult(statusResult);

        // Send stage update for image generation task status
        sendStageUpdate(requestId, 'image-generation-task-status', `Image generation task ${taskId} status: ${status}`, 'in-progress');
        
        if (status === 'completed') {
          completed = true;
          // Send stage update for image generation task completion
          sendStageUpdate(requestId, 'image-generation-task-completed', 'Image generation task completed!', 'completed');

          // Update the new Ad object with the results of the image generation task
          newAd.adImageUrl = url;
          newAd.adImagePrompt = adTheme.image_prompt;
          newAd.adTheme = adTheme.theme;
          newAd.adCopy = adTheme.copy;
          newAd.adAudienceTargeting = adTheme.audience_targeting;

          // Add the new Ad object to the in-memory storage
          ads.push(newAd);

          // Return the new Ad object as a JSON response
          res.status(201).json(newAd);
        } else if (status === 'failed') {
          // Send stage update for image generation task failure
          sendStageUpdate(requestId, 'image-generation-task-failed', 'Image generation task failed!', 'error');
          completed = true;
        }
      }
    } catch (error) {
      console.error(`Error with MCP tool call:`, error);
  
      // Send stage update for MCP tool call error
      sendStageUpdate(requestId, 'mcp-tool-call-error', 'Failed to call ATXP MCP tool!', 'error');
  
      // Return an error response if MCP tool call fails
      const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
      res.status(500).json({ error: 'Failed to call ATXP MCP tool', details: errorMessage });
    }
  } catch (err) {
    console.error('Failed to generate ad theme:', err);
    sendStageUpdate(requestId, 'ad-theme-error', 'Failed to generate ad theme', 'error');
  }
});

// Handle OPTIONS for SSE endpoint
app.options('/api/progress', (req: Request, res: Response) => {
  res.writeHead(200, {
    'Access-Control-Allow-Origin': 'http://localhost:3000',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Cache-Control, Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS'
  });
  res.end();
});

// SSE endpoint for progress updates
app.get('/api/progress', (req: Request, res: Response) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': 'http://localhost:3000',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Cache-Control, Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS'
  });

  console.log('SSE connection established');
  // Send initial connection message
  res.write(`data: ${JSON.stringify({ type: 'connected', message: 'SSE connection established' })}\n\n`);

  // Add client to the set
  addSSEClient(res);

  // Remove client when connection closes
  req.on('close', () => {
    removeSSEClient(res);
  });
});

// Health check endpoint
app.get('/api/health', (req: Request, res: Response) => {
  res.json({ status: 'OK', message: 'Server is running' });
});

// Serve static files in production
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(path.join(__dirname, '../frontend/build')));

  app.get('*', (req: Request, res: Response) => {
    res.sendFile(path.join(__dirname, '../frontend/build', 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
