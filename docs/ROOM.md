# The companion's room (#124)

The companion has a small illustrated room in the app. She furnishes and changes it herself, mostly on her own wakes; the
owner visits it. This is the server half: the stored document, the companion's tools, and the read-only HTTP action.
Drawing it is the next ticket.

## Where it lives

One JSON document per owner, in the private store (`companion_room` table, `src/room.mjs`). A new owner's room starts with a
small default: a desk, a lamp and one plant. Each owner reads and changes only their own room.

## Tools (companion only)

- `room_get`: the whole room.
- `room_update`: `expectedVersion` and a list of `changes`, applied completely or not at all. With an old `expectedVersion`
  nothing changes and the answer is `{ applied: false, reason: "VERSION_CONFLICT", version, room }` (the current room).
  On success: `{ applied: true, version, room }`. A bad value is refused with a reason that names the field, for example
  `changes[0].item.drawing[2].fill: must be a colour like #aa33cc`, and nothing is changed.

Offered in the owner's chat and on the companion's own wakes (check-in "proactive", "followup", "heartbeat"). Not offered in
group chats, contact wakes, reminder/watch/calendar/connector/Board wakes, Minecraft turns (file tools only) or the
chat-only token API (no tools). The owner's own page cannot change the room: `/api/schedules` refuses these actions.

One tool call carries up to 16 KB of JSON (the broker's request limit); the whole room may be 64 KB, so build a big room in
several calls.

### Changes

| change | fields |
| --- | --- |
| add an item | `{ op: "add", item: { name, x, y, scale?, because, drawing }, layer?: "front" \| "back" }` (the server makes the id) |
| change an item | `{ op: "change", id, name?, because?, drawing?, scale? }` (at least one) |
| move an item | `{ op: "move", id, x, y, scale? }` |
| take it away | `{ op: "remove", id }` |
| wall, floor, lamp | `{ op: "set", wall?, floor?, lamp? }` (at least one) |

Unknown fields are refused. At most 30 changes per call.

## Format

```json
{
  "version": 7,
  "updatedAt": "2026-12-23T09:30:00.000Z",
  "wall": "#e8dcc8",
  "floor": "#b08968",
  "lamp": "auto",
  "items": [ /* back to front */ ]
}
```

- `version`: integer, +1 on every change, for conflicts. `updatedAt`: ISO time.
- `wall`, `floor`: `#rrggbb`. `lamp`: `"on"`, `"off"` or `"auto"` (the client decides by the time of day).
- Room coordinates are 400 wide by 300 high, origin top left. The window is a fixed part of the room, not an item.

### Item

| field | meaning |
| --- | --- |
| `id` | 1–40 of `a-z 0-9 -`, made by the server |
| `name` | plain text, 1–40 characters |
| `x`, `y` | where the item stands: 0–400, 0–300 |
| `scale` | 0.2–4 |
| `addedAt` | ISO time the item was added (server) |
| `because` | one short line (up to 120 characters): the real thing that made it appear |
| `drawing` | 1–60 shapes |

Names, `because` lines and text are plain: no `< > &`, quotes, braces, backslashes or control characters. Because the owner may
show the screen to others, they must not carry private details.

### Drawing

Shapes are drawn in the item's own space: (0, 0) is the item's `x`, `y` in the room, scaled by `scale`; coordinates run from
-200 to 200 (up is negative). Shape types:

- `rect`: `x y w h`, optional `rx` (corner radius)
- `circle`: `cx cy r`
- `ellipse`: `cx cy rx ry`
- `line`: `x1 y1 x2 y2`
- `path`: `d`, path data only: the letters `MmLlHhVvCcSsQqTtAaZz`, numbers, spaces, commas, dots and minus; it starts with `M`; up to 1000 characters
- `text`: `x y text`, optional `size` (4–60); text up to 40 plain characters

Every shape may have `fill` and `stroke` (`#rrggbb` or `"none"`), `strokeWidth` (0–20), `opacity` (0–1) and `rotation`
(degrees, -360–360, about the shape's centre; for `path` and `text`, about the item's origin).
All numbers are finite and in range. Limits: 40 items per room, 60 shapes per item, 64 KB per room.

### Example item

```json
{
  "id": "item-3fa9c01b2d",
  "name": "Paper boat",
  "x": 250,
  "y": 200,
  "scale": 1.2,
  "addedAt": "2026-12-23T09:30:00.000Z",
  "because": "We folded one together after the rain on Sunday",
  "drawing": [
    { "type": "path", "d": "M -30 0 L 30 0 L 18 18 L -18 18 Z", "fill": "#f4f1ea", "stroke": "#8a8577", "strokeWidth": 2 },
    { "type": "path", "d": "M 0 0 L 0 -30 L 22 0 Z", "fill": "#ffffff", "stroke": "#8a8577", "strokeWidth": 2, "opacity": 0.9 },
    { "type": "line", "x1": -34, "y1": 22, "x2": 34, "y2": 22, "stroke": "#6aa6c9", "strokeWidth": 3 },
    { "type": "text", "x": 0, "y": 38, "text": "ahoy", "size": 10, "fill": "#555566", "rotation": 0 }
  ]
}
```

## Reading it in the app

`POST /api/companion` with `{ "action": "room" }`, signed in, returns the room of that owner (read-only).
