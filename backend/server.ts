import express, { Request, Response } from 'express';
import cors from 'cors';
import bodyParser from 'body-parser';
import path from 'path';
import fs from 'fs';
import https from 'https';
import dotenv from 'dotenv';
import multer from 'multer';
import { sendSSEUpdate, addSSEClient, removeSSEClient, sendStageUpdate, sendPaymentUpdate } from './stage';

// Import the ATXP client SDK and other needed packages
import { atxpClient, ATXPAccount } from '@atxp/client';
import { ConsoleLogger, LogLevel } from '@atxp/common';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateObject } from 'ai';
import { z } from 'zod';
import BigNumber from 'bignumber.js';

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

type ModelInfo = { id: string; [key: string]: any };

// Helper function to get the pricing for a model by its ID
async function getModelPricingById(modelId: string): Promise<any> {
  const url = 'https://llm.atxp.ai/v1/models';

  const body: string = await new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${ATXP_CONNECTION_STRING}`,
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data);
        } else {
          reject(new Error(`Failed to fetch models: ${res.statusCode} ${data}`));
        }
      });
    });
    req.on('error', reject);
    req.end();
  });

  const json = JSON.parse(body);
  const models: ModelInfo[] = Array.isArray(json) ? json : (Array.isArray(json?.data) ? json.data : []);

  const found = models.find((m) => {
    if (!m || typeof m.id !== 'string') return false;
    return m.id === modelId || m.id.endsWith(`/${modelId}`);
  });

  if (!found) return null;

  const existingPricing = (found as any).pricing ?? (found as any).tokenPricing ?? (found as any).price ?? null;
  if (existingPricing) return existingPricing;

  // Default pricing shape from ATXP LLM Gateway models list: cost_in / cost_out
  return {
    cost_in: (found as any).cost_in ?? null,
    cost_out: (found as any).cost_out ?? null,
  };
}

// Set up CORS and body parsing middleware
app.use(cors({
  origin: ['http://localhost:3000', 'http://localhost:3001'],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cache-Control']
}));
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Set up uploads directory and static serving for uploaded files
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const base = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9-_]/g, '_');
    cb(null, `${Date.now()}-${base}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) return cb(null, true);
    cb(new Error('Only image files are allowed'));
  },
});

app.use('/uploads', express.static(uploadsDir));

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
  logoUrl?: string;
  totalCost: string;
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
  getArguments: (
    prompt: string,
    referenceImages?: { url: string; description?: string }[]
  ) => (referenceImages ? { prompt, referenceImages } : { prompt }),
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

// Create a helper config object for the ATXP Filestore MCP Server
const filestoreService = {
  mcpServer: 'https://filestore.mcp.atxp.ai/',
  writeFileToolName: 'filestore_write',
  description: 'ATXP Filestore MCP server',
  getArguments: (base64Content: string) => ({ base64Content, makePublic: true }),
  getResult: (result: any) => {
    const jsonResult = result.content[0].text
    return JSON.parse(jsonResult);
  }
};

// Express API Routes
// GET URL route to fetch all previously created Ad objects
app.get('/api/ads', (req: Request, res: Response) => {
  res.json({ ads });
});

// POST URL route to create a new Ad object
app.post('/api/ads', upload.single('logo'), async (req: Request, res: Response) => {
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
  let totalCost: BigNumber = new BigNumber(0);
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
    totalCost: totalCost.toString(),
  };

  // Attach uploaded logo URL if provided
  if ((req as any).file) {
    const file = (req as any).file as Express.Multer.File;
    const publicUrl = `${req.protocol}://${req.get('host')}/uploads/${file.filename}`;
    newAd.logoUrl = publicUrl;

    try {
      // Send stage update for file storage
      sendStageUpdate(requestId, 'storing-logo', 'Storing logo using ATXP Filestore MCP server...', 'in-progress');

      // Create the ATXP Filestore MCP Server client
      const filestoreClient = await atxpClient({
        mcpServer: filestoreService.mcpServer,
        account: account,
        onPayment: async ({ payment }) => {
          totalCost = totalCost.plus(payment.amount);
          sendPaymentUpdate(requestId, {
            accountId: payment.accountId,
            resourceUrl: payment.resourceUrl,
            resourceName: payment.resourceName || 'logo storage',
            currency: payment.currency,
            amount: payment.amount.toString(),
            iss: payment.iss
          });
        },
      });

      // If the user uploaded a logo, read it from disk and upload via base64Content to the Filestore MCP server
      const absoluteFilePath = path.join(uploadsDir, file.filename);
      const base64Content = fs.readFileSync(absoluteFilePath).toString('base64');
      const filestoreResult = await filestoreClient.callTool({
        name: filestoreService.writeFileToolName,
        arguments: filestoreService.getArguments(base64Content),
      });
      const fileResult = filestoreService.getResult(filestoreResult);
      newAd.logoUrl = fileResult.url;

      // Send stage update for logo storage completion
      sendStageUpdate(requestId, 'logo-stored', 'Logo stored successfully!', 'completed');
    } catch (error) {
      console.error('Failed to store logo:', error);
      sendStageUpdate(requestId, 'logo-storage-error', 'Failed to store logo', 'error');
      return res.status(500).json({ error: 'Failed to store logo' });
    }
  }

  let adTheme: {
    theme: string,
    copy: string,
    audience_targeting: string,
    image_prompt: string
  } = {theme: '', copy: '', audience_targeting: '', image_prompt: ''};

  // Send stage update for client creation
  sendStageUpdate(requestId, 'creating-clients', `Initializing ATXP LLM Gateway client...`, 'in-progress');

  // Create the ATXP LLM Gateway client
  // This allows us to pay per-token directly from the configured ATXP account for any OpenAI-compatible model.
  const atxp = createOpenAICompatible({
    name: 'atxp',
    apiKey: process.env.ATXP_CONNECTION_STRING || '',
    baseURL: 'https://llm.atxp.ai/v1',
  });

  try {
    // Define the schema for the ad theme
    const adThemeSchema = z.object({
      theme: z.string().describe('2-5 word ad theme description'),
      copy: z.string().describe('concise ad copy'),
      audience_targeting: z.string().describe('a list of subreddits that the ad will target'),
      image_prompt: z.string().describe('Descriptive prompt for an ad image in a 4:5 or 1:1 aspect ratio'),
    });
  
    // Define the model to use through the ATXP LLM Gateway client
    const modelId = process.env.ATXP_MODEL || 'gpt-4.1';

    sendStageUpdate(requestId, 'generating-ad-theme', `Generating ad copy and image prompt using ${modelId} ...`, 'in-progress');

    // Define the prompt for the LLM to generate the ad theme
    const prompt = `You are a performance marketing strategist. Given a business website URL and a target audience description, create a high-converting ad theme grounded in brand/product benefits from the provided site.
    
    The ad copy should be less than 250 characters, including spaces and punctuation.

    The image prompt should be something that will generate a bold, mobile-first static ad-style image in a square 1:1 aspect ratio that clearly features the brand, product, or service of the specified business. The overlay text should be in a bold, easy-to-read font that is easy to understand and read and communicates the ad theme. The style should be honest, transparent, and match the business's brand personality. Use Reddit-friendly visual cues (for example, clean design, some subtle nod to Reddit's community aesthetic-minimal distractions, strong focal point, etc.). Use the business's color palette, logo (if available), and visual style to create a cohesive image.` + `\n\n` + (newAd.logoUrl ? `The logo for the business can be found at ${newAd.logoUrl} and should be included as an overlay in the generated image.` : '') + `\n\n` + `
    The audience targeting should be a list of subreddits that the ad will target. The subreddits should be a comma-separated list of subreddit names. The subreddits should be relevant to the business and the target audience. The subreddits should be a list of subreddits that the target audience is likely to be interested in. Before returning the list of subreddits, make sure to check if the subreddit is a valid subreddit by checking if it exists and is not a private subreddit. To go from a subreddit name to a subreddit URL, you can use the following format: https://www.reddit.com/<subredditName>.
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
    const { object, response, providerMetadata, usage } = await generateObject({
      model: atxp(modelId),
      output: 'object',
      schema: adThemeSchema,
      prompt,
    });

    adTheme = object;

    // Account for the cost of the LLM call made through the ATXP LLM Gateway client
    const pricing = await getModelPricingById(modelId.trim());
    if (!pricing) {
      console.error('Model not found or pricing unavailable');
    }
    const inputTokens = usage?.inputTokens ?? 0;
    const outputTokens = usage?.outputTokens ?? 0;
    const costIn = (pricing && typeof pricing.cost_in === 'number') ? pricing.cost_in : 0;
    const costOut = (pricing && typeof pricing.cost_out === 'number') ? pricing.cost_out : 0;
    totalCost = totalCost.plus((inputTokens * costIn) + (outputTokens * costOut));

    // Send stage update for ad theme generation completion
    sendStageUpdate(requestId, 'ad-theme-generated', `Generated ad theme: ${object.theme}`, 'completed');

    // Create the ATXP Image MCP Server client
    // This allows us to call the ATXP Image MCP Server tool to generate an ad image
    const imageClient = await atxpClient({
      mcpServer: imageService.mcpServer,
      account: account,
      onPayment: async ({ payment }) => {
        totalCost = totalCost.plus(payment.amount);
        sendPaymentUpdate(requestId, {
          accountId: payment.accountId,
          resourceUrl: payment.resourceUrl,
          resourceName: payment.resourceName || 'image generation',
          currency: payment.currency,
          amount: payment.amount.toString(),
          iss: payment.iss
        });
      },
    });

    // Send stage update for just before the Image MCP tool call
    sendStageUpdate(requestId, 'calling-image-mcp-tool', 'Calling ATXP Image MCP Server tool...', 'in-progress');

    try {
      // Call the Image MCP tool to generate an ad image
      const asyncResult = await imageClient.callTool({
        name: imageService.createImageAsyncToolName,
        arguments: imageService.getArguments(
          `${adTheme.image_prompt}`,
          newAd.logoUrl ? [{ url: newAd.logoUrl, description: 'use as logo' }] : undefined
        ),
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
          newAd.totalCost = totalCost.toString();

          // Add the new Ad object to the in-memory storage
          ads.push(newAd);

          // Send stage update for ad creation completion
          sendStageUpdate(requestId, 'ad-created', 'Ad created!', 'completed');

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
