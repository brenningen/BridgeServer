# RunningDummy Tournament Type Implementation

## Overview

The **RunningDummy** tournament type is a special individual tournament format specifically designed for 7 players playing on 2 tables with a rotating dummy.

### Key Features

- **Exactly 7 players**: One player rotates through as dummy each round
- **2 tables**: One table with dummy + 1 pair, one full table with 2 pairs
- **7 rounds fixed**: All real player pairs (21 total) meet exactly once
- **Dynamic suggestions**: Movement suggestions update after each round based on standings and pairings
- **SimPairs integration**: Can compare scores against a reference SimPairs tournament

---

## How It Works

### Round Structure

Each round:
- **Dummy table** (Table 1 or 2): Dummy + 1 real player pair + boards
- **Full table** (Table 2 or 1): 2 real player pairs + boards

The dummy alternates between tables each round:
- Rounds 1, 3, 5, 7: Dummy at Table 1
- Rounds 2, 4, 6: Dummy at Table 2

### Player Movement

The movement schedule uses the circle method to ensure:
- Each real player pairs with every other real player **exactly once**
- Each real player sits out with the dummy **exactly once**
- All 21 real pairings are distributed evenly across 7 rounds

### Dummy Rotation (by round)

```
Round 1: A with Dummy  → A, B-G, C-F, D-E
Round 2: G with Dummy  → G, A-F, B-E, C-D
Round 3: F with Dummy  → F, G-E, A-D, B-C
Round 4: E with Dummy  → E, F-D, G-C, A-B
Round 5: D with Dummy  → D, E-C, F-B, G-A
Round 6: C with Dummy  → C, D-B, E-A, F-G
Round 7: B with Dummy  → B, C-A, D-G, E-F
```

---

## Tournament Setup

### 1. Create a RunningDummy Tournament

```http
POST /api/v1/tournaments
Content-Type: application/json

{
  "name": "7-Player Bridge Challenge",
  "venue": "Club Room",
  "tournamentType": "running-dummy",
  "scoringFormat": "duplicate",
  "boardsPerRound": 3,
  "confirmationRequired": true,
  "liveStandingsVisible": true
}
```

**Required fields:**
- `tournamentType`: must be `"running-dummy"`
- `scoringFormat`: `"duplicate"` or `"simpairs"` (if SimPairs, include `simPairsTournamentId`)

**Default values (optional):**
- `numberOfRounds`: defaults to 7 (fixed for RunningDummy)
- `boardsPerRound`: defaults to 3

### 2. Register Players

Register exactly 7 individual entries:

```http
POST /api/v1/tournaments/{tournamentId}/entries
Content-Type: application/json

{
  "entryType": "individual",
  "displayName": "Alice Wong"
}
```

Repeat for all 7 players.

### 3. Check In Players

```http
POST /api/v1/tournaments/{tournamentId}/check-in
Content-Type: application/json

{
  "token": "player_token"
}
```

All 7 players can check in. Once checked in, they can begin play immediately.

### 4. Movement Generation (Optional)

For RunningDummy, **movement generation is optional and automatic**:

**Option A: Dynamic generation (Recommended)**
- No upfront movement generation needed
- Players start on the first round tables immediately after check-in
- As players enter bids on one table, the system calculates suggestions for the next round
- Director reviews suggestions and approves the next round's setup
- Each round is generated on-demand as play progresses

**Option B: Pre-generate all 7 rounds upfront**

If you prefer to have the full schedule visible from the start:

```http
POST /api/v1/tournaments/{tournamentId}/movement/generate
Content-Type: application/json

{
  "movementType": "running-dummy",
  "entryIds": ["e_1", "e_2", "e_3", "e_4", "e_5", "e_6", "e_7"],
  "boardsPerRound": 3,
  "numberOfRounds": 7
}
```

This pre-generates all 7 rounds with proper seat assignments.

---

## Dynamic Movement Suggestions

### How It Works

After each round's bids are entered:

1. **Director checks the suggestion** from the dashboard
2. **System analyzes:**
   - Current pairing balance (have some players paired more than others?)
   - Score distribution (is one pair winning heavily?)
   - Next available pairings from the circle method
3. **Suggestions include:**
   - Which dummy player should sit out next
   - Whether to shuffle tables for better balance
   - Visual pairing metrics

### Get Suggestions After Each Round

```http
GET /api/v1/tournaments/{tournamentId}/movement/suggest?currentRound=2
```

Returns:

```json
{
  "tournamentId": "t_1001",
  "currentRound": 2,
  "suggestions": [
    {
      "type": "next-round-setup",
      "message": "Round 3: F sits out with dummy. Suggested pairings: G-E, A-D, B-C"
    },
    {
      "type": "shuffle-recommendation",
      "severity": "low",
      "message": "Pairing balance is good. No shuffle needed."
    },
    {
      "type": "score-balancing",
      "message": "Scores are balanced. Leading pair at +5."
    }
  ],
  "pairingMetrics": {
    "avgPairingsPerPlayer": 4.2,
    "minPairings": 3,
    "maxPairings": 5,
    "imbalance": 2
  },
  "standings": [
    {
      "entryId": "e_1",
      "displayName": "Alice Wong",
      "boardsPlayed": 3,
      "totalScore": 35.5
    }
  ],
  "nextRoundPreview": {
    "roundNumber": 3,
    "tables": "scheduled"
  }
}
```

### How Suggestions Work

The system analyzes:

1. **Pairing Imbalance**: Detects if some players have paired more/less than others
2. **Score Distribution**: Flags large score gaps to inform table shuffling
3. **Next Round Structure**: Shows what tables are scheduled

After each round's bids are entered (`POST /board-results`), the director can:
- Check pairing balance with `GET /movement/suggest`
- See if a shuffle is recommended
- Proceed with the pre-generated next round or manually adjust seats

### Optional Movement Generation

Movement generation is optional. If the director does not pre-generate the seven rounds, the players can publish each hand's seating as they go. One player selects the two table layouts in the player app, assigning all seven checked-in players and leaving exactly one seat empty for the dummy:

```http
POST /api/v1/tournaments/{tournamentId}/movement/hands
Authorization: Bearer {player_session_token}
Content-Type: application/json

{
  "handNumber": 1,
  "boardNumber": 1,
  "tables": [
    {"tableNumber": 1, "seats": [
      {"seat": "N", "entryId": "e_1"},
      {"seat": "S", "entryId": null},
      {"seat": "E", "entryId": "e_2"},
      {"seat": "W", "entryId": "e_3"}
    ]},
    {"tableNumber": 2, "seats": [
      {"seat": "N", "entryId": "e_4"},
      {"seat": "S", "entryId": "e_5"},
      {"seat": "E", "entryId": "e_6"},
      {"seat": "W", "entryId": "e_7"}
    ]}
  ]
}
```

The director still starts the scheduled hand. After all results are approved, the server closes it automatically and opens the next scheduled hand.

---

## Scoring & Standings

### Duplicate Scoring

Standard matchpoint scoring comparing against all other tables.

### SimPairs Scoring

If the tournament links to a SimPairs session:

```http
POST /api/v1/tournaments
{
  "name": "7-Player vs SimPairs",
  "tournamentType": "running-dummy",
  "scoringFormat": "simpairs",
  "simPairsTournamentId": "sp_12345"
}
```

Scores are compared against national frequency data from the SimPairs tournament.

---

## Operational Flow

1. **Draft** → Create tournament, register 7 entries
2. **Check In** → Players confirm participation
3. **Generate Movement** → System creates all 7 rounds
4. **Ready** → Publish movement
5. **In Progress** → Players play each round
   - After Round 1: Enter bids/results → Check suggestions
   - After Round 2: Enter bids/results → Check suggestions
   - ... (continue through Round 7)
6. **Completed** → Final standings calculated

---

## Special Considerations

### Why 7 Rounds?

- 7 players means C(7,2) = 21 unique pairs
- 3 real pairs per round × 7 rounds = 21 pairings
- This is the minimum needed for all players to meet exactly once

### The Dummy in RunningDummy

- The dummy never actually plays cards
- One real player sits with the dummy (serves as their partner)
- That player's lone (dummy) round "pair" is stillscored with their partner's card play

### Dynamic Suggestions

After **each round's bids are entered**:
- System calculates pairing frequency
- Detects if any player is over/under-represented
- Suggests whether to reshuffle (if enabled) or proceed with the next round

### Customization

If you need to:
- **Delay a round**: Pause the tournament
- **Move a player**: Use `PATCH /movement/tables/{tableAssignmentId}/seats` to override seats
- **Adjust scoring**: Use `POST /board-results/{id}/override` if there's a dispute

---

## Director Dashboard Updates

The director panel will show:

1. **Tournament Type**: "RunningDummy" displayed in tournament info
2. **Movement** tab:
   - Displays all 7 pre-generated rounds
   - Shows which player is dummy each round
   - Displays seat assignments per table
3. **Movement Suggestion** panel:
   - Shows current pairing balance
   - Displays recommendations after each round
   - Highlights if a shuffle is warranted

---

## API Endpoints Summary

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/tournaments` | POST | Create RunningDummy tournament |
| `/tournaments/{id}/entries` | POST | Register players |
| `/tournaments/{id}/check-in` | POST | Check in a player |
| `/tournaments/{id}/movement/generate` | POST | Generate 7-round movement |
| `/tournaments/{id}/movement/publish` | POST | Publish the movement |
| `/tournaments/{id}/movement/suggest` | GET | Get dynamic suggestions |
| `/tournaments/{id}/movement` | GET | View all rounds/seats |
| `/tournaments/{id}/board-results` | POST | Enter round results |
| `/tournaments/{id}/standings` | GET | View current standings |

---

## Example: Complete Setup

```bash
# 1. Create tournament
curl -X POST http://localhost:3000/api/v1/tournaments \
  -H "Authorization: Director token_123" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Tuesday Night Duplicate",
    "tournamentType": "running-dummy",
    "numberOfRounds": 7,
    "boardsPerRound": 3
  }'

# Returns: { "tournamentId": "t_101" }

# 2. Register 7 players (repeat for each)
curl -X POST http://localhost:3000/api/v1/tournaments/t_101/entries \
  -H "Authorization: Director token_123" \
  -H "Content-Type: application/json" \
  -d '{ "entryType": "individual", "displayName": "Alice" }'

# 3-7. Register players B-G

# 8. Generate movement
curl -X POST http://localhost:3000/api/v1/tournaments/t_101/movement/generate \
  -H "Authorization: Director token_123" \
  -H "Content-Type: application/json" \
  -d '{
    "movementType": "running-dummy",
    "entryIds": ["e_1", "e_2", "e_3", "e_4", "e_5", "e_6", "e_7"],
    "boardsPerRound": 3,
    "numberOfRounds": 7
  }'

# 9. Publish
curl -X POST http://localhost:3000/api/v1/tournaments/t_101/movement/publish \
  -H "Authorization: Director token_123"

# 10. After Round 1, check suggestions
curl -X GET "http://localhost:3000/api/v1/tournaments/t_101/movement/suggest?currentRound=1" \
  -H "Authorization: Director token_123"
```

---

## Troubleshooting

| Issue | Solution |
|-------|----------|
| "RunningDummy requires exactly 7 players" | Register all 7 entries before generating movement |
| "RunningDummy movement requires exactly 7 rounds" | numberOfRounds must be 7 (not configurable) |
| Pairing imbalance detected | Run suggestions endpoint to see if shuffle is needed |
| Wrong player at wrong table | Use PATCH /movement/tables/{id}/seats to override |
| Late player arrival | Close current round, add player, regenerate next round manually |

