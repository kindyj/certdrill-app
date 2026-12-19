// A function to get embeddings from OpenAI

// Import dependencies
require('dotenv').config();
const axios = require('axios');

async function getEmbeddings(inputText) {
    const API_KEY = process.env.OPENAI_API_KEY;
    const API_URL = 'https://api.openai.com/v1/embeddings';
    
    try {
        const response = await axios.post(
            API_URL,
            {
                model: 'text-embedding-3-small',
                input: inputText,
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${API_KEY}`,
                },
                timeout: 15000,
            }
        );
        //console.log('Response:', response.data.data[0].embedding);
        return response.data.data[0].embedding;
    } catch (error) {
        const status = error.response?.status;
        const message = error.response?.data?.error?.message || error.message;
        console.error(`Error getting embeddings: HTTP ${status ?? 'N/A'} — ${message}`);
        const err = new Error(message);
        err.status = status;
        throw err;
    }
}

module.exports = getEmbeddings;