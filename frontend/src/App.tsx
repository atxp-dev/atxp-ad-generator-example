import React, { useState, useEffect, FormEvent, ChangeEvent, useRef } from 'react';
import JSZip from 'jszip';
import axios from 'axios';
import './App.css';

// Define the Ad interface to match the Ad interface in the backend
// TODO: Update this interface to have the properties you need for your use case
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
  totalCost: string;
}

// Define the Stage interface for progress tracking
interface Stage {
  id: string;
  stage: string;
  message: string;
  timestamp: string;
  status: 'pending' | 'in-progress' | 'completed' | 'error' | 'final';
}

// Define the SSE message interface
interface SSEMessage {
  type: string;
  id?: string;
  stage?: string;
  message?: string;
  timestamp?: string;
  status?: 'pending' | 'in-progress' | 'completed' | 'error' | 'final';
}

function App(): JSX.Element {
  const [ads, setAds] = useState<Ad[]>([]);
  const [businessUrl, setBusinessUrl] = useState<string>('');
  const [targetAudience, setTargetAudience] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [currentStage, setCurrentStage] = useState<Stage | null>(null);
  const [stageHistory, setStageHistory] = useState<Stage[]>([]);
  const [isStageHistoryOpen, setIsStageHistoryOpen] = useState<boolean>(false);
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoPreviewUrl, setLogoPreviewUrl] = useState<string>('');
  const [logoError, setLogoError] = useState<string>('');
  const [logoInputKey, setLogoInputKey] = useState<number>(0);
  const accordionContentRef = useRef<HTMLDivElement | null>(null);

  // Auto-scroll Process History to bottom when opened or updated
  useEffect(() => {
    if (!isStageHistoryOpen) return;
    const el = accordionContentRef.current;
    if (!el) return;

    const scrollToBottom = () => {
      el.scrollTop = el.scrollHeight;
    };

    const raf = requestAnimationFrame(scrollToBottom);
    const timer = window.setTimeout(scrollToBottom, 350); // after CSS transition

    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [isStageHistoryOpen, stageHistory.length]);

  // Fetch ads on component mount
  useEffect(() => {
    console.log('App component mounted, setting up SSE and fetching ads...');
    fetchAds();
    const cleanup = setupSSE();

    // Cleanup function
    return () => {
      console.log('App component unmounting, cleaning up SSE...');
      if (cleanup) cleanup();
    };
  }, []);

  const setupSSE = () => {
    console.log('Setting up SSE connection...');
    // Use the full backend URL for SSE connection to avoid proxy issues
    const eventSource = new EventSource('http://localhost:3001/api/progress');

    eventSource.onopen = (event) => {
      console.log('SSE connection opened:', event);
    };

    eventSource.onmessage = (event) => {
      console.log('SSE message received:', event.data);
      try {
        const data: SSEMessage = JSON.parse(event.data);
        console.log('Parsed SSE data:', data);

        if (data.type === 'stage-update' && data.id && data.stage && data.message && data.timestamp && data.status) {
          const stage: Stage = {
            id: data.id,
            stage: data.stage,
            message: data.message,
            timestamp: data.timestamp,
            status: data.status
          };

          console.log('Processing stage update:', stage);
          setCurrentStage(stage);
          setStageHistory(prev => [...prev, stage]);

          // Clear current stage after a delay if finalized or error
          if (stage.status === 'final' || stage.status === 'error') {
            if (stage.stage === 'final') {
              // Keep the final completion stage visible indefinitely
              // It will be cleared when a new process starts (in handleSubmit)
            } else {
              // Clear intermediate completed/error stages after 3 seconds
              setTimeout(() => {
                setCurrentStage(null);
              }, 3000);
            }
          }
        } else if (data.type === 'connected') {
          console.log('SSE connection established:', data.message);
        }
      } catch (error) {
        console.error('Error parsing SSE message:', error);
      }
    };

    eventSource.onerror = (error) => {
      console.error('SSE connection error:', error);
      eventSource.close();
      // Attempt to reconnect after a delay
      setTimeout(() => {
        console.log('Attempting to reconnect SSE...');
        setupSSE();
      }, 5000);
    };

    return () => {
      console.log('Closing SSE connection...');
      eventSource.close();
    };
  };

  // Revoke object URL when logo preview changes/unmounts
  useEffect(() => {
    return () => {
      if (logoPreviewUrl) {
        URL.revokeObjectURL(logoPreviewUrl);
      }
    };
  }, [logoPreviewUrl]);

  const fetchAds = async (): Promise<void> => {
    try {
      setLoading(true);
      const response = await axios.get<{ ads: Ad[] }>('/api/ads');
      const sorted = response.data.ads
        .slice()
        .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      setAds(sorted);
      setError('');
    } catch (err) {
      setError('Failed to fetch ads');
      console.error('Error fetching ads:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();

    if (!businessUrl.trim() || !targetAudience.trim()) {
      setError('Please enter a business URL and a target audience');
      return;
    }

    try {
      setLoading(true);
      setError('');
      setStageHistory([]); // Clear previous stage history
      setCurrentStage(null); // Clear any previous current stage

      // Prepare multipart form data
      const formData = new FormData();
      formData.append('businessUrl', businessUrl);
      formData.append('targetAudience', targetAudience);
      if (logoFile) {
        formData.append('logo', logoFile);
      }

      // Send the businessUrl, targetAudience, and optional logo to the backend
      const response = await axios.post<Ad>('/api/ads', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      setAds(prevAds => [response.data, ...prevAds]);
      setBusinessUrl('');
      setTargetAudience('');
      if (logoPreviewUrl) URL.revokeObjectURL(logoPreviewUrl);
      setLogoFile(null);
      setLogoPreviewUrl('');
      setLogoError('');
      setLogoInputKey(prev => prev + 1); // reset file input
    } catch (err) {
      setError('Failed to submit');
      console.error('Error submitting ad:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleBusinessUrlChange = (e: ChangeEvent<HTMLInputElement>): void => {
    setBusinessUrl(e.target.value);
  };

  const handleTargetAudienceChange = (e: ChangeEvent<HTMLInputElement>): void => {
    setTargetAudience(e.target.value);
  };

  const handleLogoChange = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files && e.target.files[0] ? e.target.files[0] : null;
    setLogoError('');
    if (!file) {
      setLogoFile(null);
      setLogoPreviewUrl('');
      return;
    }
    if (!file.type.startsWith('image/')) {
      setLogoError('Please upload an image file');
      return;
    }
    const maxSize = 5 * 1024 * 1024; // 5MB
    if (file.size > maxSize) {
      setLogoError('Logo must be under 5MB');
      return;
    }
    setLogoFile(file);
    const objectUrl = URL.createObjectURL(file);
    setLogoPreviewUrl(objectUrl);
  };

  const formatDate = (timestamp: string): string => {
    return new Date(timestamp).toLocaleString();
  };

  const formatUSDC = (value: string | number): string => {
    const amount = Number(value);
    if (Number.isNaN(amount)) return String(value);
    return new Intl.NumberFormat('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  };

  const getStageIcon = (status: string): string => {
    switch (status) {
      case 'final':
      case 'completed':
        return '✅';
      case 'error':
        return '❌';
      case 'in-progress':
        return '⏳';
      case 'payment':
        return '💰';
      default:
        return '⏸️';
    }
  };

  const getStageColor = (status: string): string => {
    switch (status) {
      case 'final':
      case 'completed':
        return '#4caf50';
      case 'error':
        return '#f44336';
      case 'in-progress':
        return '#2196f3';
      case 'payment':
        return '#ff9800';
      default:
        return '#9e9e9e';
    }
  };

  // Parse a comma-separated list of subreddit identifiers into normalized "r/<name>" entries
  const parseSubreddits = (targets: string): string[] => {
    if (!targets) return [];
    return targets
      .split(/[,\n]/)
      .map(s => s.trim())
      .filter(Boolean)
      .map(s => {
        let name = s
          // remove surrounding brackets or punctuation
          .replace(/^[\s\[\(]+|[\s\]\),.;:]+$/g, '')
          .replace(/^https?:\/\/www\.reddit\.com\//i, '')
          .replace(/^https?:\/\/reddit\.com\//i, '')
          .replace(/^\//, '');
        if (!/^r\//i.test(name)) {
          name = `r/${name}`;
        }
        return name;
      });
  };

  const renderSubredditLinks = (targets: string): JSX.Element => {
    const subreddits = parseSubreddits(targets);
    return (
      <>
        {subreddits.map((sr, idx) => (
          <React.Fragment key={`${sr}-${idx}`}>
            <a
              href={`https://www.reddit.com/${sr}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {sr}
            </a>
            {idx < subreddits.length - 1 ? ', ' : ''}
          </React.Fragment>
        ))}
      </>
    );
  };

  const downloadAdZip = async (ad: Ad): Promise<void> => {
    const zip = new JSZip();
    try {
      const imgResponse = await fetch(ad.adImageUrl, { mode: 'cors' });
      if (!imgResponse.ok) throw new Error(`Failed to fetch image: ${imgResponse.status}`);
      const imageBlob = await imgResponse.blob();

      const md = [
        `# Ad ${ad.id}`,
        ``, 
        `Business URL: ${ad.businessUrl}`,
        `Target audience: ${ad.targetAudience}`,
        `Ad theme: ${ad.adTheme}`,
        `Ad copy: ${ad.adCopy}`,
        `Ad audience targeting: ${ad.adAudienceTargeting}`,
        `Created at: ${formatDate(ad.timestamp)}`,
      ].join('\n');

      const folder = zip.folder(`ad-${ad.id}`);
      if (!folder) throw new Error('Failed to create zip folder');

      const imageExt = (() => {
        try {
          const url = new URL(ad.adImageUrl);
          const pathname = url.pathname.toLowerCase();
          if (pathname.endsWith('.png')) return 'png';
          if (pathname.endsWith('.jpg') || pathname.endsWith('.jpeg')) return 'jpg';
          if (pathname.endsWith('.webp')) return 'webp';
          return 'png';
        } catch {
          return 'png';
        }
      })();

      folder.file(`ad-${ad.id}.${imageExt}`, imageBlob);
      folder.file(`ad-${ad.id}.md`, md);

      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ad-${ad.id}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('ZIP download failed:', err);
      // Fallback: open image
      window.open(ad.adImageUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const toggleStageHistory = () => {
    setIsStageHistoryOpen(!isStageHistoryOpen);
  };

  return (
    <div className="App">
      <header className="App-header">
        <h1>ATXP Ad Generator</h1>
        <p>Generate high-converting ads for your business; powered by <a href="https://atxp.ai" target="_blank" rel="noopener noreferrer">ATXP</a>.</p>
      </header>

      <main className="App-main">
        <form onSubmit={handleSubmit} className="text-form">
          {/* Row 1: sentence with business URL */}
          <div className="input-group">
            <span>I want to market </span>
            <input
              type="url"
              value={businessUrl}
              onChange={handleBusinessUrlChange}
              placeholder="Business URL"
              className="text-input business-input"
              disabled={loading}
              tabIndex={1}
            />
            <span> to </span>
          </div>

          {/* Row 2: Target Audience full-width */}
          <div className="input-group">
            <input
              type="text"
              value={targetAudience}
              onChange={handleTargetAudienceChange}
              placeholder="Target audience"
              className="text-input target-input"
              disabled={loading}
              tabIndex={2}
            />
          </div>

          <div className="logo-upload">
            <label htmlFor="logo" className="logo-label">Optional: Upload your logo</label>
            <div className="logo-row">
              <input
                key={logoInputKey}
                id="logo"
                name="logo"
                type="file"
                accept="image/png, image/jpeg, image/webp, image/svg+xml"
                onChange={handleLogoChange}
                disabled={loading}
                className="file-input"
                aria-describedby={logoError ? 'logo-error' : undefined}
              />
              <label
                htmlFor="logo"
                className={`upload-button${loading ? ' disabled' : ''}`}
                aria-disabled={loading}
              >
                Choose logo
              </label>
              {logoPreviewUrl && (
                <img src={logoPreviewUrl} alt="Logo preview" className="logo-preview" />
              )}
              <button
                type="submit"
                className="submit-button align-right"
                disabled={loading || !businessUrl.trim() || !targetAudience.trim()}
              >
                {loading ? 'Generating...' : 'Generate'}
              </button>
            </div>
            {logoError && (
              <div id="logo-error" className="logo-error" role="alert">{logoError}</div>
            )}
            <small className="logo-hint">PNG, JPG, WEBP, or SVG. Max 5MB.</small>
          </div>
        </form>

        {error && <div className="error-message">{error}</div>}

        {/* Progress Indicator */}
        {currentStage && (
          <div className="progress-indicator">
            <h3>Current Progress</h3>
            <div
              className="current-stage"
              style={{ borderLeftColor: getStageColor(currentStage.status) }}
            >
              <div className="stage-header">
                <span className="stage-icon">{getStageIcon(currentStage.status)}</span>
                <span className="stage-name">{currentStage.stage}</span>
              </div>
              <p className="stage-message">{currentStage.message}</p>
              <small className="stage-timestamp">
                {formatDate(currentStage.timestamp)}
              </small>
            </div>
          </div>
        )}

        {/* Stage History Accordion */}
        {stageHistory.length > 0 && (
          <div className="stage-history-accordion">
            <button
              className="accordion-header"
              onClick={toggleStageHistory}
              aria-expanded={isStageHistoryOpen}
            >
              <h3>Process History ({stageHistory.length})</h3>
              <span className="accordion-icon">
                {isStageHistoryOpen ? '▼' : '▶'}
              </span>
            </button>
            <div
              className={`accordion-content ${isStageHistoryOpen ? 'open' : ''}`}
              ref={accordionContentRef}
            >
              <div className="stages-list">
                {stageHistory.map((stage, index) => (
                  <div
                    key={`${stage.id}-${index}`}
                    className="stage-item"
                    style={{ borderLeftColor: getStageColor(stage.status) }}
                  >
                    <div className="stage-header">
                      <span className="stage-icon">{getStageIcon(stage.status)}</span>
                      <span className="stage-name">{stage.stage}</span>
                    </div>
                    <p className="stage-message">{stage.message}</p>
                    <small className="stage-timestamp">
                      {formatDate(stage.timestamp)}
                    </small>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        <div className="ads-container">
          <h2>Created Ads</h2>
          {loading && ads.length === 0 ? (
            <p>Loading...</p>
          ) : ads.length === 0 ? (
            <p>No ads submitted yet.</p>
          ) : (
            <div className="ads-list">
              {ads.map((ad) => (
                <div key={ad.id} className="ad-item">
                  <p className="ad-content"><strong>Business URL:</strong> {ad.businessUrl}</p>
                  <p className="ad-content"><strong>Target audience:</strong> {ad.targetAudience}</p>
                  <p className="ad-content"><strong>Theme:</strong> {ad.adTheme}</p>
                  <p className="ad-content"><strong>Copy:</strong> {ad.adCopy}</p>
                  <p className="ad-content"><strong>Audience targeting:</strong> {renderSubredditLinks(ad.adAudienceTargeting)}</p>
                  <img src={ad.adImageUrl} alt="Ad image" className="ad-image" />
                  <small className="ad-timestamp">
                    <p><strong>Created:</strong> {formatDate(ad.timestamp)}</p>
                    <br />
                    <p><strong>Cost:</strong> ${formatUSDC(ad.totalCost)} USDC</p>
                  </small>
                  <button
                      type="button"
                      className="download-button"
                      onClick={() => downloadAdZip(ad)}
                    >
                      Download
                    </button>
                </div>
              ))}
            </div>
        )}
        </div>
      </main>
    </div>
  );
}

export default App;
