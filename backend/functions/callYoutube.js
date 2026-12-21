const youtubeClient = require("./youtubeClient");
require("dotenv").config(); // Load environment variables from a .env file for local development

/**
 * Fetches the top YouTube video based on the search query.
 *
 * @param {string} searchQuery - The search term to query YouTube.
 * @returns {Promise<{ title: string, link: string } | null>} - The top video's title and link or null if an error occurs.
 */
const fetchTopYouTubeVideo = async (searchQuery, excludeIds = []) => {
  try {
    const API_KEY = process.env.YOUTUBE_API_KEY; // Use environment variable for security
    if (!API_KEY) {
      throw new Error("YouTube API key is not defined in environment variables.");
    }

    const MAX_RESULTS = 5;
    const url = `https://www.googleapis.com/youtube/v3/search?key=${API_KEY}&part=snippet&q=${encodeURIComponent(
      searchQuery
    )}&type=video&maxResults=${MAX_RESULTS}`;

    // Fetch data from YouTube API
    const response = await youtubeClient.get(url);

    // Check if we got results
    if (!response.data.items || response.data.items.length === 0) {
      throw new Error("No videos found.");
    }

    // Skip any blacklisted video IDs
    const items = response.data.items || [];
    const candidates = items.filter(item => !excludeIds.includes(item.id.videoId));
    if (!candidates.length) return null;

    // Filter to embeddable videos only
    const ids = candidates.map(item => item.id.videoId).join(',');
    const statusRes = await youtubeClient.get(
      `https://www.googleapis.com/youtube/v3/videos?key=${API_KEY}&id=${ids}&part=status`
    );
    const embeddableIds = new Set(
      (statusRes.data.items || [])
        .filter(v => v.status.embeddable)
        .map(v => v.id)
    );
    const best = candidates.find(item => embeddableIds.has(item.id.videoId));
    if (!best) return null;

    return {
      title: best.snippet.title,
      link: `https://www.youtube.com/watch?v=${best.id.videoId}`,
    };
  } catch (error) {
    console.error("Error fetching YouTube video:", error.message);
    return null;
  }
};

module.exports = fetchTopYouTubeVideo;

/*
// Example usage
fetchTopYouTubeVideo("pizza").then((video) => {
  if (video) {
    console.log(`Top Video: ${video.title}`);
    console.log(`Watch here: ${video.link}`);
  } else {
    console.log("No video found.");
  }
});

*/