// ==========================================
// CONFIGURATION & CONSTANTS
// ==========================================
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const CACHE_TTL_MS = 10 * 60 * 1000;

const providerCaches = {};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const workerDomain = url.origin;

    const authError = verifyApiKey(url, env);
    if (authError) {
      return authError;
    }

    const apiKeyParam =
      env.API_KEY && env.API_KEY.trim() !== ""
        ? `&key=${encodeURIComponent(env.API_KEY)}`
        : "";

    const providers = buildProvidersFromEnv(env);

    if (providers.length === 0) {
      return new Response(
        "Error: No provider environment variables (P1, P2, etc.) configured.",
        { status: 500 }
      );
    }

    // ==========================================
    // PRIVATE GITHUB FILE DOWNLOAD
    // Example: /download?file=exports/report.csv
    // ==========================================
    if (url.pathname === "/download") {
      if (!env.GH_TOKEN || !env.GH_OWNER || !env.GH_REPO || !env.GH_REF) {
        return new Response("Download configuration is incomplete.", { status: 500 });
      }

      const file = url.searchParams.get("file");
      const allowedFiles = getAllowedDownloadPaths(env);

      if (!file || !allowedFiles.includes(file)) {
        return new Response("File not found.", { status: 404 });
      }

      try {
        const githubResponse = await fetchPrivateGitHubFile(file, env);

        if (!githubResponse.ok) {
          return new Response("Unable to download file.", {
            status: githubResponse.status === 404 ? 404 : 502
          });
        }

        const filename = file.split("/").pop()?.replace(/["\\\r\n]/g, "_") || "download";
        const filename = safeFilename(filePath.split("/").pop() || "download");
        const mode = url.searchParams.get("mode") === "view" ? "inline" : "attachment";
        const contentType = getContentType(filename);
        
        return new Response(githubResponse.body, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Content-Disposition": `${mode}; filename="${filename}"`,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff"
          });

      } catch (error) {
        return new Response(`Worker Error: ${error.message}`, { status: 502 });
      }
    }

    function getContentType(filename) {
      const extension = filename.split(".").pop()?.toLowerCase();
      const types = {
        txt: "text/plain; charset=utf-8",
        json: "application/json; charset=utf-8",
        csv: "text/csv; charset=utf-8",
        xml: "application/xml; charset=utf-8",
        pdf: "application/pdf"
      };
      return types[extension] || "application/octet-stream";
    }

    // ==========================================
    // ROUTE 1: Split playlist
    // ==========================================
    const splitMatch = url.pathname.match(
      /^\/playlist_([a-zA-Z0-9]+)\.m3u$/
    );

    if (splitMatch) {
      const requestedPrefix = splitMatch[1].toLowerCase();
      const targetProvider = providers.find(
        provider => provider.prefix === requestedPrefix
      );

      if (!targetProvider) {
        return new Response(
          `Error: Provider playlist '${requestedPrefix}' not found.`,
          { status: 404 }
        );
      }

      try {
        const singlePlaylist = await buildSingleProviderPlaylist(
          workerDomain,
          targetProvider,
          apiKeyParam,
          env
        );

        return new Response(singlePlaylist, {
          headers: {
            "Content-Type": "audio/x-mpegurl",
            "Content-Disposition": `inline; filename="playlist_${requestedPrefix}.m3u"`,
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-cache"
          }
        });
      } catch (error) {
        return new Response(`Worker Error: ${error.message}`, { status: 500 });
      }
    }

    // ==========================================
    // ROUTE 2: Merged playlist
    // ==========================================
    if (url.pathname === "/playlist.m3u") {
      try {
        const mergedPlaylist = await buildNamespacedPlaylist(
          workerDomain,
          providers,
          apiKeyParam,
          env
        );

        return new Response(mergedPlaylist, {
          headers: {
            "Content-Type": "audio/x-mpegurl",
            "Content-Disposition": 'inline; filename="playlist.m3u"',
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-cache"
          }
        });
      } catch (error) {
        return new Response(`Worker Error: ${error.message}`, { status: 500 });
      }
    }

    // ==========================================
    // ROUTE 3: Stream proxy
    // ==========================================
    if (url.pathname === "/live/stream") {
      const rawStreamId = url.searchParams.get("id");

      if (!rawStreamId) {
        return new Response("Error: Missing 'id' parameter.", { status: 400 });
      }

      const cleanId = sanitizeStreamId(rawStreamId);
      const { prefix, targetId } = parseNamespacedId(cleanId);

      try {
        let targetStreamUrl = null;

        if (prefix) {
          targetStreamUrl = await findStreamInSpecificProvider(
            providers,
            prefix,
            targetId,
            env
          );
        } else {
          targetStreamUrl = await findStreamAcrossProviders(
            providers,
            targetId,
            env
          );
        }

        if (!targetStreamUrl) {
          return new Response(
            `Error: Stream ID '${targetId}' not found.`,
            { status: 404 }
          );
        }

        const formattedUrl = convertToM3U8Url(targetStreamUrl);

        const m3u8Content = [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-STREAM-INF:PROGRAM-ID=1,AVERAGE-BANDWIDTH=2200000,BANDWIDTH=2200000",
          formattedUrl
        ].join("\n");

        return new Response(m3u8Content, {
          headers: {
            "Content-Type": "application/vnd.apple.mpegurl",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-cache"
          }
        });
      } catch (error) {
        return new Response(`Worker Error: ${error.message}`, { status: 500 });
      }
    }

    return new Response(await nginx(), {
      headers: {
        "Content-Type": "text/html; charset=UTF-8"
      }
    });
  }
};

async function nginx() {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <title>Welcome to nginx!</title>
      <style>
        body {
          width: 35em;
          margin: 0 auto;
          font-family: Tahoma, Verdana, Arial, sans-serif;
        }
      </style>
    </head>
    <body>
      <h1>Welcome to nginx!</h1>
      <p>If you see this page, the nginx web server is successfully installed and
      working. Further configuration is required.</p>
      <p>For online documentation and support please refer to
      <a href="http://nginx.org/">nginx.org</a>.<br/>
      Commercial support is available at
      <a href="http://nginx.com/">nginx.com</a>.</p>
      <p><em>Thank you for using nginx.</em></p>
    </body>
    </html>
  `;
}

// ==========================================
// PRIVATE GITHUB DOWNLOAD HELPERS
// ==========================================

function getAllowedDownloadPaths(env) {
  return (env.DOWNLOAD_PATHS || "")
    .split(",")
    .map(path => path.trim().replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
}

async function fetchPrivateGitHubFile(filePath, env) {
  const owner = env.GH_OWNER.trim();
  const repo = env.GH_REPO.trim();
  const ref = env.GH_REF.trim();

  const encodedPath = filePath
    .split("/")
    .map(segment => encodeURIComponent(segment))
    .join("/");

  const apiUrl =
    `https://api.github.com/repos/${encodeURIComponent(owner)}/` +
    `${encodeURIComponent(repo)}/contents/${encodedPath}`;

  const url = new URL(apiUrl);
  url.searchParams.set("ref", ref);

  return fetch(url.toString(), {
    headers: {
      "Accept": "application/vnd.github.raw+json",
      "Authorization": `Bearer ${env.GH_TOKEN.trim()}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": DEFAULT_USER_AGENT
    }
  });
}

// ==========================================
// EXISTING HELPER FUNCTIONS
// ==========================================

function verifyApiKey(url, env) {
  if (!env.API_KEY || env.API_KEY.trim() === "") {
    return null;
  }

  const clientKey = url.searchParams.get("key");

  if (!clientKey || clientKey !== env.API_KEY) {
    return new Response("401 Unauthorized: Invalid or missing API key.", {
      status: 401,
      headers: { "Content-Type": "text/plain" }
    });
  }

  return null;
}

function buildProvidersFromEnv(env) {
  const providers = [];

  for (let i = 1; i <= 10; i++) {
    const key = `P${i}`;
    const url = env[key];

    if (url && typeof url === "string" && url.trim().length > 0) {
      providers.push({
        prefix: `p${i}`,
        name: `Provider_${i}`,
        url: url.trim(),
        enabled: true,
        headers: { "User-Agent": DEFAULT_USER_AGENT }
      });
    }
  }

  return providers;
}

async function getOrFetchProviderM3U(provider, env) {
  const now = Date.now();
  const cacheKey = provider.name;

  if (!providerCaches[cacheKey]) {
    providerCaches[cacheKey] = {
      content: null,
      lastFetch: 0
    };
  }

  const cache = providerCaches[cacheKey];

  if (
    cache.content &&
    now - cache.lastFetch < CACHE_TTL_MS
  ) {
    return cache.content;
  }

  const requestHeaders = {
    "User-Agent": DEFAULT_USER_AGENT,
    ...(provider.headers || {})
  };

  if (
    isGitHubUrl(provider.url) &&
    env.GH_TOKEN &&
    env.GH_TOKEN.trim() !== ""
  ) {
    requestHeaders["Authorization"] =
      `Bearer ${env.GH_TOKEN.trim()}`;
  }

  const response = await fetch(provider.url, {
    method: "GET",
    headers: requestHeaders
  });

  if (!response.ok) {
    return cache.content || null;
  }

  cache.content = await response.text();
  cache.lastFetch = now;
  return cache.content;
}

function isGitHubUrl(urlString) {
  try {
    const hostname = new URL(urlString).hostname.toLowerCase();
    return (
      hostname === "github.com" ||
      hostname === "www.github.com" ||
      hostname === "raw.githubusercontent.com" ||
      hostname === "api.github.com"
    );
  } catch {
    return false;
  }
}

async function buildSingleProviderPlaylist(
  workerDomain,
  provider,
  apiKeyParam,
  env
) {
  const linesOutput = ["#EXTM3U"];

  const rawM3u = await getOrFetchProviderM3U(provider, env);
  if (!rawM3u) {
    return "#EXTM3U\n";
  }

  const lines = rawM3u.split("\n");

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (line.startsWith("#EXTM3U")) {
      continue;
    }

    if (line.startsWith("http")) {
      const streamId = extractStreamId(line);

      if (streamId) {
        linesOutput.push(
          `${workerDomain}/live/stream?id=${provider.prefix}_${streamId}.m3u8${apiKeyParam}`
        );
      } else {
        linesOutput.push(line);
      }
    } else {
      linesOutput.push(line);
    }
  }

  return linesOutput.join("\n");
}

async function buildNamespacedPlaylist(
  workerDomain,
  providers,
  apiKeyParam,
  env
) {
  const combinedLines = ["#EXTM3U"];

  for (const provider of providers) {
    if (!provider.enabled) {
      continue;
    }

    const rawM3u = await getOrFetchProviderM3U(provider, env);
    if (!rawM3u) {
      continue;
    }

    const lines = rawM3u.split("\n");

    for (const rawLine of lines) {
      const line = rawLine.trim();

      if (line.startsWith("#EXTM3U")) {
        continue;
      }

      if (line.startsWith("http")) {
        const streamId = extractStreamId(line);

        if (streamId) {
          combinedLines.push(
            `${workerDomain}/live/stream?id=${provider.prefix}_${streamId}.m3u8${apiKeyParam}`
          );
        } else {
          combinedLines.push(line);
        }
      } else {
        combinedLines.push(line);
      }
    }
  }

  return combinedLines.join("\n");
}

function sanitizeStreamId(idParam) {
  return idParam.replace(/\.(m3u8|ts|mpd|m3u)$/i, "");
}

function parseNamespacedId(fullId) {
  const match = fullId.match(/^([a-zA-Z0-9]+)_(.+)$/);

  if (match) {
    return {
      prefix: match[1],
      targetId: match[2]
    };
  }

  return {
    prefix: null,
    targetId: fullId
  };
}

async function findStreamInSpecificProvider(
  providers,
  prefix,
  streamId,
  env
) {
  const provider = providers.find(
    item => item.prefix === prefix && item.enabled
  );

  if (!provider) {
    return null;
  }

  const m3uText = await getOrFetchProviderM3U(provider, env);
  if (!m3uText) {
    return null;
  }

  return parseM3UForId(m3uText, streamId);
}

async function findStreamAcrossProviders(
  providers,
  streamId,
  env
) {
  for (const provider of providers) {
    if (!provider.enabled) {
      continue;
    }

    const m3uText = await getOrFetchProviderM3U(provider, env);
    if (!m3uText) {
      continue;
    }

    const streamUrl = parseM3UForId(m3uText, streamId);
    if (streamUrl) {
      return streamUrl;
    }
  }

  return null;
}

function extractStreamId(streamUrl) {
  try {
    const parsed = new URL(streamUrl);

    if (parsed.searchParams.has("stream")) {
      return sanitizeStreamId(parsed.searchParams.get("stream"));
    }

    if (parsed.searchParams.has("id")) {
      return sanitizeStreamId(parsed.searchParams.get("id"));
    }

    const pathSegments = parsed.pathname.split("/").filter(Boolean);
    if (pathSegments.length === 0) {
      return null;
    }

    const lastSegment =
      pathSegments[pathSegments.length - 1];

    if (lastSegment.toLowerCase().startsWith("index")) {
      const parentFolder =
        pathSegments[pathSegments.length - 2];

      return parentFolder
        ? sanitizeStreamId(parentFolder)
        : null;
    }

    const match = lastSegment.match(
      /([a-zA-Z0-9_-]+)(?:\.(m3u8|ts|mpd|m3u))?$/i
    );

    return match
      ? sanitizeStreamId(match[1])
      : null;
  } catch {
    return null;
  }
}

function parseM3UForId(m3uContent, streamId) {
  const lines = m3uContent.split("\n");

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (line.startsWith("http")) {
      const lineId = extractStreamId(line);

      if (lineId && lineId === streamId) {
        return line;
      }
    }
  }

  return null;
}

function convertToM3U8Url(rawUrl) {
  try {
    const parsedUrl = new URL(rawUrl);

    if (parsedUrl.searchParams.has("extension")) {
      parsedUrl.searchParams.set("extension", "m3u8");
    }

    let updatedUrl = parsedUrl.toString();

    if (parsedUrl.pathname.endsWith(".ts")) {
      updatedUrl = updatedUrl.replace(
        /\.ts(\?|$)/,
        ".m3u8$1"
      );
    }

    return updatedUrl;
  } catch {
    return rawUrl;
  }
}
