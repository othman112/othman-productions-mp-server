# Othman Productions Multiplayer Server

One shared WebSocket backend for all Othman Productions multiplayer games. It hosts many games, each with its own
id and its own rooms, and runs many matches at once.
- **Server-run games:** the server decides; it checks every move and gives players seat tokens so they can reconnect.
- **Relay games:** a phone or laptop hosts the match; the server checks every player message and protects the room
  with a secret key.
- **Cleanup:** idle rooms close by themselves.

**Layout**
- `src/`: the server.
- `games/`: one module per game. Today: `doodle-clash`.
- `test/`: integration tests (`npm test`).
- `../docs/PROTOCOL.md`, `../docs/ADDING_A_GAME.md`: the details.
- `../godot/addons/op_multiplayer/`: the reusable Godot client (`OPHostLink`, `OPClient`).

**Run:** `npm install`, then `npm start` (port from `PORT`, default 8080).

**Render (free plan):**
- Web Service, build `npm install`, start `npm start`, health check `/health`. `render.yaml` describes it.
- The free instance sleeps after 15 min without traffic. The first visit after that waits about a minute.
- WebSocket traffic keeps it awake.
- A game can later get its own server: deploy the same code with `GAMES=<game-id>`.
