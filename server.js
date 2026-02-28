const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const helmet = require("helmet");
const fs = require('fs');

// Load environment variables from .env file if it exists (for local development)
// In production (Render), environment variables are set directly in the dashboard
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
    try {
        require('dotenv').config({ path: envPath });
        console.log('Loaded .env from:', envPath);
    } catch (e) {
        console.log('dotenv not installed, using system environment variables');
    }
} else {
    console.log('No .env file found, using system environment variables');
}

// Debug: Log if MONGODB_URI is set (without revealing the value)
console.log('MONGODB_URI:', process.env.MONGODB_URI ? 'Set (hidden for security)' : 'NOT SET - will use localhost fallback');

// Use MongoDB database module (with fallback to local files)
const {
    saveGame,
    getGame,
    getAllGames,
    deleteGame,
    updateGameLikes,
    updateGameDislikes,
    updateGameVisits,
    saveGameSync,
    getGameSync,
    getAllGamesSync,
    deleteGameSync,
    saveMap,
    getMap,
    getAllMaps,
    deleteMap,
    savePlayer,
    getPlayer,
    getPlayerByNickname,
    getAllNicknames,
    deletePlayer,
    registerAccount,
    loginAccount,
    updateAccountPassword,
    deleteAccount,
    getAccount,
    saveGameSession,
    getGameSession,
    getAllGameSessions,
    deleteGameSession,
    deleteAllGameSessions,
    initDatabase,
    getDatabaseStatus,
    closeDatabase
} = require('./database-mongo');

// Initialize database connection
initDatabase();

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    },
    transports: ['websocket', 'polling'],
    // Enable per-message compression with a threshold to reduce bandwidth for large payloads
    perMessageDeflate: {
        threshold: 1024
    },
    // Faster liveness detection to drop stale sockets
    pingInterval: 15000,
    pingTimeout: 10000
});

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'players_data.json');
let playersData = {};

const MAPS_DIR = path.join(__dirname, 'maps');
// Ensure maps directory exists
if (!fs.existsSync(MAPS_DIR)) {
    fs.mkdirSync(MAPS_DIR);
}

const THUMBNAILS_DIR = path.join(__dirname, 'thumbnails');
// Ensure thumbnails directory exists
if (!fs.existsSync(THUMBNAILS_DIR)) {
    fs.mkdirSync(THUMBNAILS_DIR);
}

// Load existing player data from file
if (fs.existsSync(DATA_FILE)) {
    playersData = JSON.parse(fs.readFileSync(DATA_FILE));
}

// Save player data to file
function savePlayersData() {
    fs.writeFileSync(DATA_FILE, JSON.stringify(playersData, null, 2));
}

// Serve static files
app.use(express.static(__dirname));

// Serve thumbnails directory
app.use('/thumbnails', express.static(THUMBNAILS_DIR));

// Routes
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Game details page route with pretty URL: /games/:gameId/:gameName (serves index.html for game details view)
app.get('/games/:gameId/:gameName', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Play game route: /play/:gameId/:gameName (serves game.html for actual gameplay)
app.get('/play/:gameId/:gameName', (req, res) => {
    res.sendFile(path.join(__dirname, 'game.html'));
});

// Health check endpoint with database status
app.get('/health', (req, res) => {
    const dbStatus = getDatabaseStatus();
    res.json({ 
        status: 'ok', 
        players: Object.keys(players).length,
        database: {
            type: dbStatus.type,
            connected: dbStatus.connected,
            warning: !dbStatus.connected ? 'DATA WILL NOT PERSIST - MongoDB not connected!' : null
        }
    });
});

// Database status endpoint for debugging
app.get('/api/db-status', (req, res) => {
    const dbStatus = getDatabaseStatus();
    res.json({
        database: dbStatus,
        message: dbStatus.connected 
            ? 'MongoDB connected - data will persist' 
            : 'WARNING: Using local file storage - data will be lost on server restart! Set MONGODB_URI environment variable.'
    });
});

// Clear all game sessions (useful for maintenance/testing)
app.post('/api/clear-sessions', async (req, res) => {
    try {
        await deleteAllGameSessions();
        parts = {};
        partOwnership = {};
        res.json({ success: true, message: 'All game sessions cleared' });
    } catch (error) {
        res.status(500).json({ error: 'Failed to clear sessions' });
    }
});

// Get saved game sessions info
app.get('/api/sessions', async (req, res) => {
    try {
        const sessions = await getAllGameSessions();
        res.json({ sessions: sessions.map(s => ({
            sessionId: s.sessionId,
            roomName: s.roomName,
            partCount: Object.keys(s.data.parts || {}).length,
            updatedAt: s.updatedAt
        })) });
    } catch (error) {
        res.status(500).json({ error: 'Failed to get sessions' });
    }
});

// Add JSON parsing middleware before API routes (with larger limit for game publishing)
app.use(express.json({ limit: '50mb' }));

// Account API endpoints
app.post('/api/register', async (req, res) => {
    try {
        const { username, password } = req.body || {};
        if (!username || !password) {
            return res.status(400).json({ success: false, message: 'Username and password are required' });
        }
        if (username.length < 3) {
            return res.status(400).json({ success: false, message: 'Username must be at least 3 characters' });
        }
        if (password.length < 4) {
            return res.status(400).json({ success: false, message: 'Password must be at least 4 characters' });
        }
        const result = await registerAccount(username, password);
        res.json(result);
    } catch (error) {
        console.error('Error registering user:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        if (!username || !password) {
            return res.status(400).json({ success: false, message: 'Username and password are required' });
        }
        const result = await loginAccount(username, password);
        res.json(result);
    } catch (error) {
        console.error('Error logging in:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

app.put('/api/change-password', async (req, res) => {
    try {
        const { username, currentPassword, newPassword } = req.body;
        if (!username || !currentPassword || !newPassword) {
            return res.status(400).json({ success: false, message: 'All fields are required' });
        }
        // First verify current password
        const loginResult = await loginAccount(username, currentPassword);
        if (!loginResult.success) {
            return res.status(400).json({ success: false, message: 'Current password is incorrect' });
        }
        if (newPassword.length < 4) {
            return res.status(400).json({ success: false, message: 'New password must be at least 4 characters' });
        }
        const result = await updateAccountPassword(username, newPassword);
        res.json(result);
    } catch (error) {
        console.error('Error changing password:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

app.delete('/api/account', async (req, res) => {
    try {
        const { username, password } = req.body;
        if (!username || !password) {
            return res.status(400).json({ success: false, message: 'Username and password are required' });
        }
        // Verify password before deleting
        const loginResult = await loginAccount(username, password);
        if (!loginResult.success) {
            return res.status(400).json({ success: false, message: 'Password is incorrect' });
        }
        const result = await deleteAccount(username);
        res.json(result);
    } catch (error) {
        console.error('Error deleting account:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Search users by username pattern
app.get('/api/users/search', async (req, res) => {
    try {
        const { q } = req.query;
        if (!q || q.length < 1) {
            return res.json({ users: [] });
        }
        // Since we can't do LIKE queries easily in sql.js, we'll get all nicknames from players table
        // Note: This only searches players who have played the game, not all registered accounts
        const nicknames = await getAllNicknames();
        const matchingUsers = nicknames.filter(nickname => 
            nickname.toLowerCase().includes(q.toLowerCase())
        );
        res.json({ users: matchingUsers.slice(0, 10) }); // Return max 10 results
    } catch (error) {
        console.error('Error searching users:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Get user exists check
app.get('/api/users/exists/:username', async (req, res) => {
    try {
        const { username } = req.params;
        const account = await getAccount(username);
        const player = await getPlayerByNickname(username);
        res.json({ 
            exists: !!(account || player),
            hasAccount: !!account,
            hasProfile: !!player
        });
    } catch (error) {
        console.error('Error checking user exists:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Map persistence API (SQLite database)
app.get('/api/maps', async (req, res) => {
    try {
        const maps = await getAllMaps();
        res.json({ maps });
    } catch (e) {
        res.status(500).json({ error: 'Failed to list maps' });
    }
});

app.get('/api/maps/:name', async (req, res) => {
    try {
        const safe = String(req.params.name || '').replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 64);
        if (!safe) return res.status(400).json({ error: 'Invalid name' });
        const mapData = await getMap(safe);
        if (!mapData) return res.status(404).json({ error: 'Not found' });
        res.type('application/json').send(JSON.stringify(mapData));
    } catch (e) {
        res.status(500).json({ error: 'Failed to load map' });
    }
});

app.post('/api/maps/:name', async (req, res) => {
    try {
        const safe = String(req.params.name || '').replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 64);
        if (!safe) return res.status(400).json({ error: 'Invalid name' });
        const data = req.body;
        if (!data || typeof data !== 'object') {
            return res.status(400).json({ error: 'Invalid JSON body' });
        }
        data.name = safe;
        data.updatedAt = new Date().toISOString();
        if (!data.createdAt) data.createdAt = data.updatedAt;

        const result = await saveMap(safe, data);
        if (result.success) {
            res.json({ ok: true, name: safe });
        } else {
            res.status(500).json({ error: 'Failed to save map' });
        }
    } catch (e) {
        res.status(500).json({ error: 'Failed to save map' });
    }
});

app.use(
  helmet.contentSecurityPolicy({
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
      // Allow secure and insecure websocket connections (wss/ws) in addition to self
      connectSrc: ["'self'", "ws:", "wss:"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: [],
    },
  })
);

// Helper function to save data URL as file
function saveDataUrlAsFile(dataUrl, filename) {
    return new Promise((resolve, reject) => {
        try {
            // Ensure thumbnails directory exists
            if (!fs.existsSync(THUMBNAILS_DIR)) {
                fs.mkdirSync(THUMBNAILS_DIR, { recursive: true });
            }

            // Extract base64 data from data URL
            const matches = dataUrl.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
            if (!matches || matches.length !== 3) {
                reject(new Error('Invalid data URL'));
                return;
            }

            const mimeType = matches[1];
            const base64Data = matches[2];
            const buffer = Buffer.from(base64Data, 'base64');

            const filePath = path.join(THUMBNAILS_DIR, filename);
            fs.writeFile(filePath, buffer, (err) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(filePath);
                }
            });
        } catch (error) {
            reject(error);
        }
    });
}

// Games API endpoint for publishing (SQLite database)
app.post('/api/games', async (req, res) => {
    try {
        const gameData = req.body;

        // Check if this is an update to existing game
        let isUpdate = false;
        let existingGame = null;
        if (gameData.gameId) {
            existingGame = await getGame(gameData.gameId);
            isUpdate = !!existingGame;
        }

        if (!gameData || (!isUpdate && !gameData.title)) {
            return res.status(400).json({ error: 'Game title is required for new games' });
        }

        // Generate game ID if not provided
        const gameId = gameData.gameId || 'game_' + Date.now();

        // For updates, merge with existing data
        let finalGameData = gameData;
        if (isUpdate) {
            finalGameData = { ...existingGame, ...gameData };
        }

        // Handle thumbnail if it's a data URL
        if (finalGameData.thumbnail && finalGameData.thumbnail.startsWith('data:')) {
            try {
                // Extract mime type to determine file extension
                const matches = finalGameData.thumbnail.match(/^data:([A-Za-z-+\/]+);base64,/);
                const mimeType = matches ? matches[1] : 'image/png';
                let extension = mimeType.split('/')[1] || 'png'; // e.g., 'png', 'jpeg', 'jpg'
                if (extension === 'jpeg') extension = 'jpg'; // Use 'jpg' instead of 'jpeg'
                const thumbnailFilename = `${gameId}_thumbnail.${extension}`;
                await saveDataUrlAsFile(finalGameData.thumbnail, thumbnailFilename);
                // Update game data to use file path instead of data URL
                finalGameData.thumbnail = `/thumbnails/${thumbnailFilename}`;
            } catch (error) {
                console.warn('Failed to save thumbnail as file, keeping existing:', error);
                // Keep existing thumbnail for updates
                if (isUpdate && existingGame.thumbnail) {
                    finalGameData.thumbnail = existingGame.thumbnail;
                } else {
                    finalGameData.thumbnail = 'thumbnail1.jpg';
                }
            }
        } else if (!isUpdate) {
            finalGameData.thumbnail = 'thumbnail1.jpg';
        }

        // Ensure creator_id is set (should be passed from frontend)
        if (!finalGameData.creator_id) {
            return res.status(400).json({ error: 'Creator ID is required' });
        }

        // Save game data to database
        const result = await saveGame(gameId, finalGameData);
        if (!result.success) {
            return res.status(500).json({ error: 'Failed to save game' });
        }

        const action = isUpdate ? 'updated' : 'published';
        console.log(`Game "${finalGameData.title}" ${action} with ID: ${gameId} by creator: ${finalGameData.creator_id}`);

        const message = isUpdate ? 'Game updated successfully' : 'Game published successfully';
        res.json({
            success: true,
            gameId: gameId,
            message: message
        });
    } catch (error) {
        console.error('Error publishing game:', error);
        res.status(500).json({ error: 'Failed to publish game' });
    }
});

// Get published games (SQLite database)
app.get('/api/games', async (req, res) => {
    try {
        const games = await getAllGames();
        res.json({ games });
    } catch (error) {
        console.error('Error listing games:', error);
        res.status(500).json({ error: 'Failed to list games' });
    }
});

// Get specific game (SQLite database)
app.get('/api/games/:gameId', async (req, res) => {
    try {
        const gameId = req.params.gameId;
        const gameData = await getGame(gameId);

        if (!gameData) {
            return res.status(404).json({ error: 'Game not found' });
        }

        res.json(gameData);
    } catch (error) {
        console.error('Error loading game:', error);
        res.status(500).json({ error: 'Failed to load game' });
    }
});

// Update specific game (SQLite database)
app.put('/api/games/:gameId', async (req, res) => {
    try {
        const gameId = req.params.gameId;
        const updateData = req.body;

        // Check if game exists
        const existingGame = await getGame(gameId);
        if (!existingGame) {
            return res.status(404).json({ error: 'Game not found' });
        }

        // Handle thumbnail if it's a data URL
        if (updateData.thumbnail && updateData.thumbnail.startsWith('data:')) {
            try {
                // Extract mime type to determine file extension
                const matches = updateData.thumbnail.match(/^data:([A-Za-z-+\/]+);base64,/);
                const mimeType = matches ? matches[1] : 'image/png';
                let extension = mimeType.split('/')[1] || 'png';
                if (extension === 'jpeg') extension = 'jpg';
                const thumbnailFilename = `${gameId}_thumbnail.${extension}`;
                await saveDataUrlAsFile(updateData.thumbnail, thumbnailFilename);
                // Update game data to use file path instead of data URL
                updateData.thumbnail = `/thumbnails/${thumbnailFilename}`;
            } catch (error) {
                console.warn('Failed to save thumbnail as file, keeping existing:', error);
                // Keep existing thumbnail
                updateData.thumbnail = existingGame.thumbnail;
            }
        }

        // Merge with existing data
        const updatedGameData = { ...existingGame, ...updateData, updatedAt: new Date().toISOString() };

        // Save updated game data to database
        const result = await saveGame(gameId, updatedGameData);
        if (!result.success) {
            return res.status(500).json({ error: 'Failed to update game' });
        }

        console.log(`Game "${updatedGameData.title}" updated with ID: ${gameId}`);

        res.json({
            success: true,
            gameId: gameId,
            message: 'Game updated successfully'
        });
    } catch (error) {
        console.error('Error updating game:', error);
        res.status(500).json({ error: 'Failed to update game' });
    }
});

// Get game details with player count
app.get('/api/game-details/:gameId', async (req, res) => {
    try {
        const gameId = req.params.gameId;
        const gameData = await getGame(gameId);

        if (!gameData) {
            return res.status(404).json({ error: 'Game not found' });
        }

        // Get player count in room
        const room = io.sockets.adapter.rooms.get(gameId);
        const playerCount = room ? room.size : 0;

        res.json({
            ...gameData,
            playing: playerCount
        });
    } catch (error) {
        console.error('Error loading game details:', error);
        res.status(500).json({ error: 'Failed to load game details' });
    }
});

// Delete specific game (SQLite database)
app.delete('/api/games/:gameId', async (req, res) => {
    try {
        const gameId = req.params.gameId;

        // Check if game exists
        const gameData = await getGame(gameId);
        if (!gameData) {
            return res.status(404).json({ error: 'Game not found' });
        }

        // Delete thumbnail file if it exists
        if (gameData.thumbnail && gameData.thumbnail.startsWith('/thumbnails/')) {
            const thumbnailPath = path.join(__dirname, gameData.thumbnail);
            try {
                if (fs.existsSync(thumbnailPath)) {
                    fs.unlinkSync(thumbnailPath);
                    console.log(`Deleted thumbnail file: ${thumbnailPath}`);
                }
            } catch (error) {
                console.warn('Failed to delete thumbnail file:', error);
            }
        }

        // Delete game from database
        const result = await deleteGame(gameId);
        if (!result.success) {
            return res.status(500).json({ error: 'Failed to delete game' });
        }

        console.log(`Game "${gameData.title}" deleted with ID: ${gameId}`);

        res.json({
            success: true,
            message: 'Game deleted successfully'
        });
    } catch (error) {
        console.error('Error deleting game:', error);
        res.status(500).json({ error: 'Failed to delete game' });
    }
});

// Like a game
app.put('/api/games/:gameId/like', async (req, res) => {
    try {
        const gameId = req.params.gameId;

        // Check if game exists
        const gameData = await getGame(gameId);
        if (!gameData) {
            return res.status(404).json({ error: 'Game not found' });
        }

        // Increment likes
        const result = await updateGameLikes(gameId, 1);
        if (!result.success) {
            return res.status(500).json({ error: 'Failed to like game' });
        }

        // Get updated game data
        const updatedGame = await getGame(gameId);

        res.json({
            success: true,
            likes: updatedGame.likes,
            dislikes: updatedGame.dislikes
        });
    } catch (error) {
        console.error('Error liking game:', error);
        res.status(500).json({ error: 'Failed to like game' });
    }
});

// Rate a game (like/dislike with toggle)
app.put('/api/games/:gameId/rate', async (req, res) => {
    try {
        const gameId = req.params.gameId;
        const { action } = req.body;

        // Check if game exists
        const gameData = await getGame(gameId);
        if (!gameData) {
            return res.status(404).json({ error: 'Game not found' });
        }

        if (action === 'like') {
            await updateGameLikes(gameId, 1);
        } else if (action === 'dislike') {
            await updateGameDislikes(gameId, 1);
        } else if (action === 'change_to_like') {
            await updateGameDislikes(gameId, -1);
            await updateGameLikes(gameId, 1);
        } else if (action === 'change_to_dislike') {
            await updateGameLikes(gameId, -1);
            await updateGameDislikes(gameId, 1);
        } else if (action === 'remove_like') {
            await updateGameLikes(gameId, -1);
        } else if (action === 'remove_dislike') {
            await updateGameDislikes(gameId, -1);
        } else {
            return res.status(400).json({ error: 'Invalid action' });
        }

        // Get updated game data
        const updatedGame = await getGame(gameId);

        res.json({
            success: true,
            likes: updatedGame.likes,
            dislikes: updatedGame.dislikes
        });
    } catch (error) {
        console.error('Error rating game:', error);
        res.status(500).json({ error: 'Failed to rate game' });
    }
});

// Increment game visits
app.post('/api/games/:gameId/visit', async (req, res) => {
    try {
        const gameId = req.params.gameId;

        // Check if game exists
        const gameData = await getGame(gameId);
        if (!gameData) {
            return res.status(404).json({ error: 'Game not found' });
        }

        await updateGameVisits(gameId, 1);

        // Get updated game data
        const updatedGame = await getGame(gameId);

        res.json({
            success: true,
            visits: updatedGame.visits
        });
    } catch (error) {
        console.error('Error incrementing visits:', error);
        res.status(500).json({ error: 'Failed to increment visits' });
    }
});

// Get user stats (total visits for all games)
app.get('/api/user/:username/stats', async (req, res) => {
    try {
        const username = req.params.username;

        // Get all games by this creator
        const allGames = await getAllGames();
        const userGames = allGames.filter(game => game.creator_id === username);

        // Calculate total visits
        const totalVisits = userGames.reduce((sum, game) => sum + (game.visits || 0), 0);

        res.json({
            totalVisits: totalVisits,
            totalGames: userGames.length
        });
    } catch (error) {
        console.error('Error getting user stats:', error);
        res.status(500).json({ error: 'Failed to get user stats' });
    }
});

// Get games by user
app.get('/api/user/:username/games', async (req, res) => {
    try {
        const username = req.params.username;

        // Get all games by this creator
        const allGames = await getAllGames();
        const userGames = allGames.filter(game => game.creator_id === username);

        res.json({ games: userGames });
    } catch (error) {
        console.error('Error getting user games:', error);
        res.status(500).json({ error: 'Failed to get user games' });
    }
});

// Store connected players
let players = {};
const activeNicknames = {};
const GAME_TICK_RATE = 30; // 30 updates per second
// Networking/synchronization tunables
const MAX_MOVE_RATE = 30; // Max accepted move packets per second per client
const WORLD_BOUNDS = { xz: 5000, yMin: 0, yMax: 5000 }; // Clamp world to a reasonable area to avoid bad data

// IMPROVED SYNC: Server-side physics simulation constants
const SERVER_PHYSICS_RATE = 60; // 60 Hz physics simulation
const SERVER_BROADCAST_RATE = 20; // Broadcast to clients at 20 Hz
const GRAVITY = -9.81 * 10; // Roblox-like gravity (scaled)
const DAMPING = 0.99; // Velocity damping per tick

// Part physics state (server authoritative)
let partPhysicsState = {}; // room -> partName -> { velocity, lastUpdate, isAnchored }

// Physics ownership for parts
let partOwnership = {}; // partName -> ownerId

// Store parts per room
let parts = {}; // room -> { partName: partData }

// Previous part state for delta compression
let lastPartStates = {}; // room -> partName -> last sent state

// Session auto-save interval (save every 30 seconds)
const SESSION_SAVE_INTERVAL = 30000;
let sessionSaveTimer = null;

// Physics tick timer (server-side physics simulation)
let physicsTimer = null;

// Server-side physics update for a single room
function updateServerPhysics(roomName) {
    const roomParts = parts[roomName];
    const physicsState = partPhysicsState[roomName];
    if (!roomParts || !physicsState) return;
    
    const dt = 1 / SERVER_PHYSICS_RATE;
    
    Object.keys(roomParts).forEach(partName => {
        const part = roomParts[partName];
        const phys = physicsState[partName];
        
        // Skip anchored parts
        if (part.Anchored === true || part.Anchored === 'true') return;
        if (!phys || phys.isAnchored) return;
        
        // Skip parts with invalid positions (prevent NaN propagation)
        if (!part.position || 
            isNaN(part.position.x) || 
            isNaN(part.position.y) || 
            isNaN(part.position.z)) {
            return;
        }
        
        // Apply gravity if part has velocity
        if (phys.velocity) {
            // Validate velocity before applying
            if (isNaN(phys.velocity.x) || isNaN(phys.velocity.y) || isNaN(phys.velocity.z)) {
                phys.velocity = { x: 0, y: 0, z: 0 };
                return;
            }
            
            // Apply gravity
            phys.velocity.y += GRAVITY * dt;
            
            // Apply damping
            phys.velocity.x *= DAMPING;
            phys.velocity.y *= DAMPING;
            phys.velocity.z *= DAMPING;
            
            // Update position based on velocity
            if (part.position) {
                part.position.x += phys.velocity.x * dt;
                part.position.y += phys.velocity.y * dt;
                part.position.z += phys.velocity.z * dt;
                
                // Validate new position
                if (isNaN(part.position.x) || isNaN(part.position.y) || isNaN(part.position.z)) {
                    part.position.x = 0;
                    part.position.y = 3;
                    part.position.z = 0;
                    phys.velocity = { x: 0, y: 0, z: 0 };
                    return;
                }
                
                // Ground collision (y = 0)
                if (part.position.y < 0) {
                    part.position.y = 0;
                    // Bounce with energy loss
                    if (phys.velocity.y < -1) {
                        phys.velocity.y *= -0.5; // bounce factor
                    } else {
                        phys.velocity.y = 0;
                    }
                }
                
                // Clamp to world bounds
                part.position.x = Math.max(-WORLD_BOUNDS.xz, Math.min(WORLD_BOUNDS.xz, part.position.x));
                part.position.z = Math.max(-WORLD_BOUNDS.xz, Math.min(WORLD_BOUNDS.xz, part.position.z));
            }
        }
        
        phys.lastUpdate = Date.now();
    });
}

// Broadcast physics updates to clients in a room
function broadcastPhysicsUpdates(roomName) {
    const roomParts = parts[roomName];
    const lastStates = lastPartStates[roomName] || {};
    
    if (!roomParts) return;
    
    const updates = [];
    
    Object.keys(roomParts).forEach(partName => {
        const part = roomParts[partName];
        const lastState = lastStates[partName];
        
        // Only broadcast if position changed significantly
        let shouldBroadcast = false;
        let delta = { name: partName };
        
        if (!lastState || !lastState.position) {
            shouldBroadcast = true;
            delta.position = part.position;
            delta.rotation = part.rotation;
        } else {
            // Check position delta
            const dx = (part.position?.x || 0) - (lastState.position?.x || 0);
            const dy = (part.position?.y || 0) - (lastState.position?.y || 0);
            const dz = (part.position?.z || 0) - (lastState.position?.z || 0);
            const dist = Math.sqrt(dx*dx + dy*dy + dz*dz);
            
            if (dist > 0.05) { // 5cm threshold
                shouldBroadcast = true;
                delta.position = part.position;
            }
            
            // Check rotation delta
            if (part.rotation) {
                const rx = (part.rotation?.x || 0) - (lastState.rotation?.x || 0);
                const ry = (part.rotation?.y || 0) - (lastState.rotation?.y || 0);
                const rz = (part.rotation?.z || 0) - (lastState.rotation?.z || 0);
                const rotDist = Math.sqrt(rx*rx + ry*ry + rz*rz);
                
                if (rotDist > 0.02) { // ~1 degree threshold
                    shouldBroadcast = true;
                    delta.rotation = part.rotation;
                }
            }
        }
        
        // Include velocity for physics parts
        if (partPhysicsState[roomName] && partPhysicsState[roomName][partName]) {
            const vel = partPhysicsState[roomName][partName].velocity;
            if (vel && (Math.abs(vel.x) > 0.1 || Math.abs(vel.y) > 0.1 || Math.abs(vel.z) > 0.1)) {
                delta.velocity = vel;
            }
        }
        
        if (shouldBroadcast) {
            updates.push(delta);
            lastStates[partName] = {
                position: part.position ? {...part.position} : null,
                rotation: part.rotation ? {...part.rotation} : null
            };
        }
    });
    
    lastPartStates[roomName] = lastStates;
    
    // Broadcast all updates as a batch
    if (updates.length > 0) {
        io.to(roomName).emit('partsUpdated', updates);
    }
}

// Start server physics loop
function startServerPhysics() {
    if (physicsTimer) clearInterval(physicsTimer);
    
    // Physics simulation at 60Hz
    physicsTimer = setInterval(() => {
        const rooms = Object.keys(parts);
        rooms.forEach(roomName => {
            updateServerPhysics(roomName);
        });
    }, 1000 / SERVER_PHYSICS_RATE);
    
    // Broadcast at lower rate (20Hz)
    setInterval(() => {
        const rooms = Object.keys(parts);
        rooms.forEach(roomName => {
            broadcastPhysicsUpdates(roomName);
        });
    }, 1000 / SERVER_BROADCAST_RATE);
    
    console.log('Server physics simulation started');
}

// Save game session to database
async function persistSession(roomName) {
    try {
        const roomParts = parts[roomName] || {};
        const sessionData = {
            parts: roomParts,
            partOwnership: Object.fromEntries(
                Object.entries(partOwnership).filter(([part]) => 
                    roomParts[part] !== undefined
                )
            )
        };
        await saveGameSession(roomName, roomName, sessionData);
    } catch (err) {
        console.error('Error persisting session:', err);
    }
}

// Load all saved game sessions on startup
async function loadSavedSessions() {
    try {
        const sessions = await getAllGameSessions();
        for (const session of sessions) {
            const roomName = session.roomName;
            parts[roomName] = session.data.parts || {};
            // Merge part ownership for this room
            for (const [partName, ownerId] of Object.entries(session.data.partOwnership || {})) {
                partOwnership[partName] = ownerId;
            }
            console.log(`Loaded session for room: ${roomName}`);
        }
        console.log(`Loaded ${sessions.length} game sessions from database`);
    } catch (err) {
        console.error('Error loading saved sessions:', err);
    }
}

// Start auto-save timer
function startSessionAutoSave() {
    if (sessionSaveTimer) clearInterval(sessionSaveTimer);
    sessionSaveTimer = setInterval(async () => {
        const rooms = Object.keys(parts);
        for (const room of rooms) {
            await persistSession(room);
        }
    }, SESSION_SAVE_INTERVAL);
    console.log('Game session auto-save enabled');
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, Number(v) || 0));
}
function normalizeAngle(a) {
  // keep angle between -PI..PI
  a = Number(a) || 0;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

// Socket.IO connection handling
io.on('connection', (socket) => {
    console.log(`Player connected: ${socket.id}`);

    // Room selection (per-game isolation)
    const roomName = (socket.handshake && socket.handshake.auth && socket.handshake.auth.room)
        ? String(socket.handshake.auth.room)
        : 'default';
    socket.join(roomName);
    socket.roomName = roomName;

    // REGISTRO DE NICKNAME ÚNICO
    socket.on('register', ({ nickname, faceId }) => {
        // Bloqueia nick duplicado
        if (Object.values(activeNicknames).includes(nickname)) {
            socket.emit('nicknameError', 'A sua conta já está sendo usada neste mesmo momento por favor saia do jogo e troque a conta');
            socket.disconnect();
            return;
        }
        
        // Increment visits only once per session when first player joins
        const gameId = roomName;
        if (gameId && gameId !== 'default' && !socket.visitsIncremented) {
            socket.visitsIncremented = true;
            // Increment visits in background (don't await)
            updateGameVisits(gameId, 1).then(() => {
                console.log(`Visit incremented for game ${gameId}`);
            }).catch(err => {
                console.error('Error incrementing visits:', err);
            });
        }

        // Marca nickname como ativo
        activeNicknames[socket.id] = nickname;
        socket.nickname = nickname;

        // Cria player
        players[socket.id] = {
            id: socket.id,
            nickname: nickname,
            room: roomName,
            x: 0, y: 3, z: 0,
            rotation: 0,
            isMoving: false,
            health: 100,
            colors: {
                head: '#FAD417',
                torso: '#00A2FF',
                arms: '#FAD417',
                legs: '#80C91C'
            },
            hatId: null,
            faceId: faceId || 'OriginalGlitchedFace.webp'
        };

        // Envia apenas os players da mesma sala para o novo
        const roomPlayers = Object.fromEntries(
            Object.entries(players).filter(([_, p]) => p.room === roomName)
        );
        socket.emit('initialPlayers', roomPlayers);
        socket.emit('initialParts', Object.values(parts[roomName] || {}));
        // Avise os outros da mesma sala
        socket.to(roomName).emit('playerJoined', players[socket.id]);
    });

    // CHAT
    socket.on('chat', msg => {
        io.to(roomName).emit('chat', { playerId: socket.id, nickname: socket.nickname, message: msg });
    });

    // MOVIMENTO
    socket.on('playerMove', (data) => {
        const now = Date.now();

        // Rate-limit incoming move packets to protect server and network
        if (socket.lastMoveAt && now - socket.lastMoveAt < (1000 / MAX_MOVE_RATE)) {
            return;
        }
        socket.lastMoveAt = now;

        const p = players[socket.id];
        if (!p) return;

        // Sanitize and clamp incoming data
        const x = clamp(data?.x, -WORLD_BOUNDS.xz, WORLD_BOUNDS.xz);
        const y = clamp(data?.y, WORLD_BOUNDS.yMin, WORLD_BOUNDS.yMax);
        const z = clamp(data?.z, -WORLD_BOUNDS.xz, WORLD_BOUNDS.xz);
        const rotation = normalizeAngle(data?.rotation ?? 0);
        const isMoving = !!data?.isMoving;
        const isInAir = !!data?.isInAir;

        p.x = x;
        p.y = y;
        p.z = z;
        p.rotation = rotation;
        p.isMoving = isMoving;
        p.isInAir = isInAir;
        p.nickname = socket.nickname; // always maintain nickname
    });

    // CUSTOMIZAÇÃO
    socket.on('playerCustomize', (colors) => {
        if (players[socket.id]) {
            players[socket.id].colors = colors;
        }
    });

    // CHAPÉU
    socket.on('equipHat', ({ hatId }) => {
        if (players[socket.id]) {
            players[socket.id].hatId = hatId;
        }
        io.to(roomName).emit('playerHatChanged', { playerId: socket.id, hatId });
    });
    
    // FACE
    socket.on('faceChange', ({ faceId }) => {
        if (players[socket.id]) {
            players[socket.id].faceId = faceId;
        }
        io.to(roomName).emit('playerFaceChanged', { playerId: socket.id, faceId });
    });

    // FERRAMENTAS
    socket.on("equipTool", (data) => {
        socket.to(roomName).emit("remoteEquip", { playerId: socket.id, tool: data.tool });
    });
    socket.on("unequipTool", (data) => {
        socket.to(roomName).emit("remoteUnequip", { playerId: socket.id, tool: data.tool });
    });

    // DANÇA
    socket.on('dance', () => {
        socket.to(roomName).emit('dance', socket.id);
    });
    socket.on('stopDance', () => {
        socket.to(roomName).emit('stopDance', socket.id);
    });

    // ROCKET
    socket.on('launchRocket', data => {
        io.to(roomName).emit('spawnRocket', data);
    });

    // EXPLOSÃO
    socket.on('explosion', (data) => {
        io.to(roomName).emit('explosion', data);
    });

    // PART CREATION SYNC
    socket.on('partCreated', (data) => {
        if (!data || !data.name) return;
        if (!parts[roomName]) parts[roomName] = {};
        if (!parts[roomName][data.name]) {
            parts[roomName][data.name] = data;
            
            // Initialize physics state for this part
            if (!partPhysicsState[roomName]) partPhysicsState[roomName] = {};
            const isAnchored = data.Anchored === true || data.Anchored === 'true';
            partPhysicsState[roomName][data.name] = {
                velocity: data.velocity || { x: 0, y: 0, z: 0 },
                lastUpdate: Date.now(),
                isAnchored: isAnchored
            };
            
            socket.to(roomName).emit('partCreated', data);
            // Persist session (fire-and-forget)
            persistSession(roomName).catch(console.error);
        }
    });

    // PART MOVEMENT SYNC: relay part transform updates to other clients in the same room
    // IMPROVED: Handle delta compression and update server physics state
    socket.on('partMoved', (data) => {
        // data should contain: { name, position?, rotation?, velocity?, priority? }
        if (!data || !data.name) return;
        
        // Initialize physics state if needed
        if (!partPhysicsState[roomName]) partPhysicsState[roomName] = {};
        if (!partPhysicsState[roomName][data.name]) {
            const part = parts[roomName]?.[data.name];
            partPhysicsState[roomName][data.name] = {
                velocity: { x: 0, y: 0, z: 0 },
                lastUpdate: Date.now(),
                isAnchored: part?.Anchored === true || part?.Anchored === 'true'
            };
        }
        
        const phys = partPhysicsState[roomName][data.name];
        
        // Update stored part data (apply delta)
        if (parts[roomName] && parts[roomName][data.name]) {
            if (data.position) {
                // If client sends full position, use it; otherwise merge with existing
                parts[roomName][data.name].position = {
                    x: data.position.x ?? parts[roomName][data.name].position?.x ?? 0,
                    y: data.position.y ?? parts[roomName][data.name].position?.y ?? 0,
                    z: data.position.z ?? parts[roomName][data.name].position?.z ?? 0
                };
            }
            if (data.rotation) {
                parts[roomName][data.name].rotation = {
                    x: data.rotation.x ?? parts[roomName][data.name].rotation?.x ?? 0,
                    y: data.rotation.y ?? parts[roomName][data.name].rotation?.y ?? 0,
                    z: data.rotation.z ?? parts[roomName][data.name].rotation?.z ?? 0
                };
            }
            
            // Update server physics state with velocity (if provided)
            if (data.velocity) {
                phys.velocity = {
                    x: data.velocity.x ?? phys.velocity?.x ?? 0,
                    y: data.velocity.y ?? phys.velocity?.y ?? 0,
                    z: data.velocity.z ?? phys.velocity?.z ?? 0
                };
            }
            
            // Update anchored state if changed
            if (data.Anchored !== undefined) {
                phys.isAnchored = data.Anchored === true || data.Anchored === 'true';
            }
            
            phys.lastUpdate = Date.now();
        }
        
        // Broadcast to others in the same room
        // Include priority hint if provided (helps client decide how urgently to apply)
        socket.to(roomName).emit('partMoved', {
            name: String(data.name),
            position: data.position,
            rotation: data.rotation,
            velocity: data.velocity || null,
            serverTime: Date.now()
        });
    });

    // PART DELETION SYNC
    socket.on('partDeleted', (data) => {
        if (!data || !data.name) return;
        if (parts[roomName]) delete parts[roomName][data.name];
        socket.to(roomName).emit('partDeleted', data);
        // Persist session (fire-and-forget)
        persistSession(roomName).catch(console.error);
    });

    // TAKE DAMAGE
    socket.on('takeDamage', ({ damage }) => {
        const p = players[socket.id];
        if (!p) return;
        p.health = Math.max(0, p.health - damage);
        if (p.health <= 0) {
            io.to(roomName).emit('playerDied', { killer: 'unknown', victim: socket.id });
        } else {
            io.to(roomName).emit('healthUpdate', { playerId: socket.id, health: p.health });
        }
    });

    // KILL EVENT -> update victim's health, emit playerDied only if health <=0
    socket.on('playerHit', ({ killer, victim }) => {
        const victimPlayer = players[victim];
        if (victimPlayer) {
            victimPlayer.health = Math.max(0, victimPlayer.health - 25);
            if (victimPlayer.health <= 0) {
                io.to(roomName).emit('playerDied', { killer, victim });
            } else {
                io.to(victim).emit('healthUpdate', { health: victimPlayer.health });
            }
        }
    });

    // RAGDOLL
    socket.on('playerRagdoll', (data) => {
        io.to(roomName).emit('playerRagdoll', data);
    });

    // RESPAWN
    socket.on('respawn', () => {
        if (players[socket.id]) {
            players[socket.id].health = 100;
        }
    });

    // ADMIN COMANDOS
    socket.on('danielCommand', () => {
        if (socket.nickname === 'daniel244') {
            if (socket.lastDaniel && Date.now() - socket.lastDaniel < 20000) return;
            socket.lastDaniel = Date.now();
            io.to(roomName).emit('danielEvent');
        }
    });
    socket.on('adminExplode', ({ target }) => {
        if (socket.nickname === 'notrealregi') {
            for (let id in players) {
                if (players[id].room === roomName && players[id].nickname === target) {
                    io.to(roomName).emit('adminExplode', { target });
                    break;
                }
            }
        }
    });

    // DESCONECTAR
    socket.on('disconnect', () => {
        delete activeNicknames[socket.id];
        const r = players[socket.id]?.room || roomName;
        delete players[socket.id];
        io.to(r).emit('playerLeft', socket.id);
    });
});

// GAME LOOP
setInterval(() => {
    // Emit per-room states to reduce cross-room traffic
    const byRoom = {};
    for (const [id, p] of Object.entries(players)) {
        const r = p.room || 'default';
        if (!byRoom[r]) byRoom[r] = {};
        byRoom[r][id] = p;
    }
    for (const [r, state] of Object.entries(byRoom)) {
        io.to(r).volatile.emit('gameState', state);
    }

    // Send initial faces data to new players
    for (const [r, state] of Object.entries(byRoom)) {
        const faces = {};
        for (const [id, p] of Object.entries(state)) {
            if (p.faceId) faces[id] = p.faceId;
        }
        if (Object.keys(faces).length > 0) {
            io.to(r).emit('initialFaces', faces);
        }
    }
}, 1000 / GAME_TICK_RATE);

// 404 handler
app.use((req, res) => {
    res.status(404).send(`
        <!DOCTYPE html>
        <html lang="pt">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>404 - Página não encontrada</title>
            <style>
                body {
                    font-family: Arial, sans-serif;
                    text-align: center;
                    background-color: #f0f0f0;
                    margin: 0;
                    padding: 50px;
                }
                .container {
                    max-width: 600px;
                    margin: 0 auto;
                    background: white;
                    padding: 40px;
                    box-shadow: 0 0 10px rgba(0,0,0,0.1);
                }
                img {
                    max-width: 100%;
                    height: auto;
                    margin-bottom: 20px;
                }
                h1 {
                    color: #333;
                    margin-bottom: 20px;
                }
                p {
                    color: #666;
                    font-size: 18px;
                }
            </style>
        </head>
        <body>
            <div class="container">
                <img src="/imgs/404.jpg" alt="404 Error">
                <h1>404 - Página não encontrada</h1>
                <p>Está página não existe! Volte agora!!!!</p>
            </div>
        </body>
        </html>
    `);
});

server.listen(PORT, '0.0.0.0', async () => {
    console.log(`Server running on port ${PORT}`);
    
    // Initialize MongoDB database connection
    await initDatabase();
    
    // Display database status with prominent warning if not connected
    const dbStatus = getDatabaseStatus();
    console.log(`Database: ${dbStatus.type} (${dbStatus.connected ? 'Connected' : 'Fallback Mode'})`);
    
    if (!dbStatus.connected) {
        console.log('\n' + '='.repeat(70));
        console.log('⚠️  WARNING: MongoDB is NOT connected!');
        console.log('⚠️  Data will NOT persist - games will be lost on server restart!');
        console.log('⚠️  Set MONGODB_URI environment variable to fix this.');
        console.log('='.repeat(70) + '\n');
    }
    
    // Server physics disabled - client runs its own Cannon.js physics
    // Keeping batch update system for position synchronization
    // startServerPhysics();
    
    // Load saved game sessions and start auto-save
    await loadSavedSessions();
    startSessionAutoSave();
    console.log(`Health check: http://localhost:${PORT}/health`);
    console.log(`Database status: http://localhost:${PORT}/api/db-status`);
});

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('\nShutting down gracefully...');
    await closeDatabase();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    console.log('\nShutting down gracefully...');
    await closeDatabase();
    process.exit(0);
});
