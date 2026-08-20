const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*" }
});

// Phục vụ file tĩnh (index.html)
app.use(express.static(__dirname));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Quản lý dữ liệu hệ thống
const players = {}; 
const lobbies = {}; 
const matchmakingQueues = { 1: [], 2: [], 3: [] };

function generateLobbyId() {
    return 'LOBBY_' + Math.random().toString(36).substring(2, 8).toUpperCase();
}

io.on('connection', (socket) => {
    console.log(`[Connect] Socket ID: ${socket.id}`);

    // Đăng ký Username
    socket.on('registerUser', (username) => {
        players[socket.id] = {
            id: socket.id,
            username: username || `Player_${socket.id.substring(0, 4)}`,
            lobbyId: null,
            status: 'IDLE'
        };
        socket.emit('registered', { socketId: socket.id, username: players[socket.id].username });
    });

    // Tạo Lobby / Tổ đội
    socket.on('createLobby', (mode = 1) => {
        const player = players[socket.id];
        if (!player) return;

        // Nếu đã ở lobby cũ thì rời đi
        if (player.lobbyId && lobbies[player.lobbyId]) {
            leaveLobby(socket);
        }

        const lobbyId = generateLobbyId();
        const lobby = {
            id: lobbyId,
            host: socket.id,
            mode: mode,
            members: [socket.id],
            isSearching: false
        };

        lobbies[lobbyId] = lobby;
        player.lobbyId = lobbyId;
        player.status = 'IN_LOBBY';

        socket.join(lobbyId);
        io.to(lobbyId).emit('lobbyUpdated', getLobbyData(lobby));
    });

    // Mời bạn qua Username
    socket.on('invitePlayer', (targetUsername) => {
        const hostPlayer = players[socket.id];
        if (!hostPlayer || !hostPlayer.lobbyId) return;

        const lobby = lobbies[hostPlayer.lobbyId];
        const targetSocketId = Object.keys(players).find(
            id => players[id].username.toLowerCase() === targetUsername.toLowerCase()
        );

        if (!targetSocketId) {
            return socket.emit('alert', `Không tìm thấy "${targetUsername}" đang online!`);
        }

        const targetPlayer = players[targetSocketId];
        if (targetPlayer.status !== 'IDLE') {
            return socket.emit('alert', `"${targetUsername}" đang trong trận hoặc tổ đội khác!`);
        }

        if (lobby.members.length >= lobby.mode * 2) {
            return socket.emit('alert', `Phòng đã đủ người (${lobby.mode}v${lobby.mode})!`);
        }

        io.to(targetSocketId).emit('receiveInvite', {
            lobbyId: lobby.id,
            from: hostPlayer.username,
            mode: lobby.mode
        });
        socket.emit('alert', `Đã gửi lời mời tới ${targetUsername}!`);
    });

    // Chấp nhận lời mời
    socket.on('acceptInvite', (lobbyId) => {
        const lobby = lobbies[lobbyId];
        const player = players[socket.id];

        if (!lobby || !player) return socket.emit('alert', 'Phòng không còn tồn tại!');
        if (lobby.members.length >= lobby.mode * 2) return socket.emit('alert', 'Phòng đã đầy!');

        if (player.lobbyId && lobbies[player.lobbyId]) {
            leaveLobby(socket);
        }

        player.lobbyId = lobbyId;
        player.status = 'IN_LOBBY';
        lobby.members.push(socket.id);
        socket.join(lobbyId);

        io.to(lobbyId).emit('lobbyUpdated', getLobbyData(lobby));
    });

    // Bắt đầu tìm trận
    socket.on('startMatchmaking', () => {
        const player = players[socket.id];
        if (!player || !player.lobbyId) return;

        const lobby = lobbies[player.lobbyId];
        if (lobby.host !== socket.id) return socket.emit('alert', 'Chỉ chủ phòng mới có thể tìm trận!');

        lobby.isSearching = true;
        io.to(lobby.id).emit('searchStatus', true);

        matchmakingQueues[lobby.mode].push(lobby.id);
        checkMatchmaking(lobby.mode);
    });

    // Đồng bộ di chuyển thời gian thực
    socket.on('playerMove', (data) => {
        const player = players[socket.id];
        if (player && player.lobbyId) {
            socket.to(player.lobbyId).emit('remotePlayerMove', {
                id: socket.id,
                x: data.x,
                y: data.y,
                facingAngle: data.facingAngle
            });
        }
    });

    // Đồng bộ hành động Ném bóng / Chuyền bóng
    socket.on('shootBall', (shootData) => {
        const player = players[socket.id];
        if (player && player.lobbyId) {
            io.to(player.lobbyId).emit('ballShot', {
                shooterId: socket.id,
                targetX: shootData.targetX,
                targetY: shootData.targetY,
                power: shootData.power
            });
        }
    });

    // Ngắt kết nối
    socket.on('disconnect', () => {
        leaveLobby(socket);
        delete players[socket.id];
        console.log(`[Disconnect] Socket ID: ${socket.id}`);
    });
});

function leaveLobby(socket) {
    const player = players[socket.id];
    if (!player || !player.lobbyId) return;

    const lobby = lobbies[player.lobbyId];
    if (lobby) {
        socket.leave(lobby.id);
        lobby.members = lobby.members.filter(id => id !== socket.id);
        if (lobby.members.length === 0) {
            delete lobbies[player.lobbyId];
        } else {
            if (lobby.host === socket.id) lobby.host = lobby.members[0];
            io.to(lobby.id).emit('lobbyUpdated', getLobbyData(lobby));
        }
    }
    player.lobbyId = null;
    player.status = 'IDLE';
}

function getLobbyData(lobby) {
    return {
        id: lobby.id,
        host: lobby.host,
        mode: lobby.mode,
        isSearching: lobby.isSearching,
        members: lobby.members.map(id => ({
            id: id,
            username: players[id] ? players[id].username : 'Player'
        }))
    };
}

function checkMatchmaking(mode) {
    const queue = matchmakingQueues[mode];
    if (queue.length >= 2) {
        const lobby1Id = queue.shift();
        const lobby2Id = queue.shift();

        const l1 = lobbies[lobby1Id];
        const l2 = lobbies[lobby2Id];

        if (l1 && l2) {
            const gameRoomId = 'GAME_' + Date.now();
            
            const gameData = {
                roomId: gameRoomId,
                mode: mode,
                teamBlue: l1.members.map(id => ({ id, username: players[id].username })),
                teamRed: l2.members.map(id => ({ id, username: players[id].username }))
            };

            [...l1.members, ...l2.members].forEach(socketId => {
                const s = io.sockets.sockets.get(socketId);
                if (s) {
                    s.leave(l1.id);
                    s.leave(l2.id);
                    s.join(gameRoomId);
                    players[socketId].lobbyId = gameRoomId;
                    players[socketId].status = 'IN_GAME';
                }
            });

            io.to(gameRoomId).emit('matchFound', gameData);
            delete lobbies[lobby1Id];
            delete lobbies[lobby2Id];
        }
    }
}

// PORT hỗ trợ Render deployment
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`🚀 Server listening on port ${PORT}`);
});
