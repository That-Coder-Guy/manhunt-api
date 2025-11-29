const express = require('express');
const cors = require('cors');
const { Mutex } = require("async-mutex");
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(cors({ 
    origin: [
        "https://people.cs.ksu.edu", 
        "https://gil-rigoristic-eleanor.ngrok-free.dev"
    ],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true
}));
app.use(express.json());

lobbies = {}

// Timeout configuration
const INACTIVITY_TIMEOUT = 60 * 1000; // 1 minute in milliseconds
const TIMEOUT_CHECK_INTERVAL = 30 * 1000; // Check every 30 seconds
const LOBBY_GRACE_PERIOD = 10 * 1000; // 10 seconds grace period for new lobbies

// Helper functions
function error_response(res, status_code, error_description, status = "error")
{
    res.status(status_code).json({ 
        status: status, 
        description: error_description
    });
}

function missing_param_response(res, param_name)
{
    error_response(res, 400, `${param_name} parameter was not provided.`, "missing_parameter");
}

function lobby_not_found_response(res)
{
    error_response(res, 200, "Lobby does not exist", "lobby_not_found");
}

function invalid_token_response(res)
{
    error_response(res, 200, "A player with this token does not exist in the lobby.", "invalid_player_token");
}

async function run_exclusive(lobby_id, callback)
{
    const mutex = lobbies[lobby_id]["player_data_mutex"];
    return await mutex.runExclusive(async () =>
    {
        return await callback(lobbies[lobby_id]);
    });
}

// Timeout checking function
async function checkPlayerTimeouts()
{
    const currentTime = Date.now();
    const lobbiesToCheck = Object.keys(lobbies);
    
    for (const lobby_id of lobbiesToCheck)
    {
        try
        {
            await run_exclusive(lobby_id, (lobby) =>
            {
                const playersToRemove = [];
                
                // Check each player for inactivity
                for (const [player_token, player_data] of Object.entries(lobby.player_data))
                {
                    const timeSinceLastActivity = currentTime - player_data.last_activity;
                    if (timeSinceLastActivity >= INACTIVITY_TIMEOUT)
                    {
                        playersToRemove.push(player_token);
                    }
                }
                
                // Remove inactive players
                for (const player_token of playersToRemove)
                {
                    delete lobby.player_data[player_token];
                    console.log(`Removed inactive player ${player_token} from lobby ${lobby_id}`);
                }
                
                // Clean up empty lobbies (with grace period for new lobbies)
                if (Object.keys(lobby.player_data).length === 0)
                {
                    const lobbyAge = currentTime - lobby.created_at;
                    if (lobbyAge >= LOBBY_GRACE_PERIOD)
                    {
                        delete lobbies[lobby_id];
                        console.log(`Removed empty lobby ${lobby_id} after grace period`);
                    }
                }
            });
        }
        catch (error)
        {
            console.error(`Error checking timeouts for lobby ${lobby_id}:`, error);
        }
    }
}

// --- Create Lobby ---
app.post("/manhunt-api/create-lobby", (req, res) =>
{
    const { lobby_name } = req.body;
    if (!lobby_name) return missing_param_response(res, "lobby_name");

    const lobby_id = uuidv4();
    const lobby_data = {
        lobby_name: lobby_name,
        player_data_mutex: new Mutex(),
        next_player_id: 1,
        player_data: {},
        created_at: Date.now()
    };

    lobbies[lobby_id] = lobby_data;

    res.json({
        status: "success",
        lobby_id: lobby_id
    });
});

// --- Join Lobby ---
app.post("/manhunt-api/join-lobby", async (req, res) =>
{
    const { lobby_id } = req.body;
    if (!lobby_id) return missing_param_response(res, "lobby_id");

    if (!(lobby_id in lobbies))
    {
        return lobby_not_found_response(res);
    }

    const player_token = uuidv4();
    return await run_exclusive(lobby_id, (lobby) =>
    {
        const player_id = lobby.next_player_id++;
        lobby.player_data[player_token] = {
            player_id: player_id,
            name: `Player ${player_id}`,
            is_seeker: false,
            latitude: null,
            longitude: null,
            location_last_updated: null,
            last_activity: Date.now(),
        };

        res.json({
            status: "success",
            lobby_name: lobby.lobby_name,
            player_token: player_token,
            player_data: lobby.player_data[player_token],
        });
    });
});

// --- Leave Lobby ---
app.post('/manhunt-api/leave-lobby', async (req, res) =>
    {
    const { lobby_id, player_token } = req.body;
    if (!lobby_id) return missing_param_response(res, "lobby_id");
    if (!player_token) return missing_param_response(res, "player_token");

    if (!(lobby_id in lobbies))
    {
        return lobby_not_found_response(res);
    }

    return await run_exclusive(lobby_id, (lobby) =>
        {
        if (player_token in lobby.player_data)
        {
            delete lobby.player_data[player_token];

            if (Object.keys(lobby.player_data).length === 0)
            {
                delete lobbies[lobby_id];
            }

            res.json({ status: "success" });
        }
        else
        {
            return invalid_token_response(res);
        }
    });
});

// --- Update Player Info (name / seeker status) ---
app.post('/manhunt-api/update-player', async (req, res) =>
{
    const { lobby_id, player_token, name: player_name, is_seeker } = req.body;
    if (!lobby_id) return missing_param_response(res, "lobby_id");
    if (!player_token) return missing_param_response(res, "player_token");

    if (!(lobby_id in lobbies)) return lobby_not_found_response(res);

    return await run_exclusive(lobby_id, (lobby) =>
    {
        const player = lobby.player_data[player_token];
        if (!player) return invalid_token_response(res);

        // Allow changing one or both fields
        let updated = false;
        if (typeof player_name === 'string' && player_name.trim().length > 0)
        {
            player.name = player_name.trim();
            updated = true;
        }
        if (typeof is_seeker === 'boolean')
        {
            player.is_seeker = is_seeker;
            updated = true;
        }

        // Update last activity timestamp
        player.last_activity = Date.now();

        if (!updated)
        {
            return error_response(res, 400, "At least one of 'name' or 'is_seeker' must be provided.", "validation_error");
        }

        res.json({
            status: "success",
            player_data: {
                player_id: player.player_id,
                name: player.name,
                is_seeker: player.is_seeker,
                latitude: player.latitude,
                longitude: player.longitude,
                location_last_updated: player.location_last_updated
            }
        });
    });
});

// --- Trade Player Data (sync location and get lobby info) ---
app.post('/manhunt-api/trade-player-data', async (req, res) =>
{
    const { lobby_id, player_token, latitude, longitude } = req.body;
    if (!lobby_id) return missing_param_response(res, "lobby_id");
    if (!player_token) return missing_param_response(res, "player_token");

    if (!(lobby_id in lobbies)) return lobby_not_found_response(res);

    return await run_exclusive(lobby_id, (lobby) =>
    {
        const player = lobby.player_data[player_token];
        if (!player) return invalid_token_response(res);

        // Update player location only if provided
        if (latitude != null && longitude != null)
        {
            player.latitude = latitude;
            player.longitude = longitude;
            player.location_last_updated = Date.now();
        }
        
        // Always update activity timestamp
        player.last_activity = Date.now();

        // Get all other players' data
        const other_players = Object.entries(lobby.player_data)
            .filter(([key, _]) => key !== player_token)
            .map(([_, value]) => ({
                player_id: value.player_id,
                name: value.name,
                is_seeker: value.is_seeker,
                latitude: value.latitude,
                longitude: value.longitude,
                location_last_updated: value.location_last_updated
            }));

        res.json({
            status: "success",
            other_players: other_players
        });
    });
});


const PORT = process.env.PORT || 3001;
app.listen(PORT, '0.0.0.0', () =>
{
    console.log(`API listening on http://0.0.0.0:${PORT}`);
});

// Start the timeout checking interval
setInterval(checkPlayerTimeouts, TIMEOUT_CHECK_INTERVAL);
