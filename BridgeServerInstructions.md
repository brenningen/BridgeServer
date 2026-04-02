I want to build a web based app, running locally on a PC or Mac, that hosts a Bridge duplicayte tournament as described below.
I need scripts that sets up the enviroment and  configuration of the host and the app itself. Note that players shall connect to this server in their browsers as well.

Write human readable code. I like functions for specific tasks. When working do not alter them.


Below is an updated API specification that supports both **pairs** and **individual/singles** duplicate bridge tournaments.

Design goals:

* one API surface for both formats
* phones identify **players**, not just pairs
* rankings are always by **entry**
* an entry is:

  * a **pair** in pairs events
  * an **individual player** in singles events
* seating is round-based and seat-specific
* score entry and confirmation work in both formats

For clarity:

* **player** = person using a phone
* **entry** = scoring unit
* **seat** = N/S/E/W in a round at a table

---

# 1. API conventions

## Base path

```http
/api/v1
```

## Content type

```http
Content-Type: application/json
Accept: application/json
```

## Authentication model

Recommended:

* organizers/directors: bearer token or managed identity-backed session
* players: magic-link token exchanged for short-lived session token

## Response shape

Use a consistent envelope.

### Success

```json
{
  "data": {},
  "meta": {
    "requestId": "req_123"
  }
}
```

### Error

```json
{
  "error": {
    "code": "validation_error",
    "message": "Board is not assigned to this table in the current round.",
    "details": {
      "boardNumber": 17,
      "tableNumber": 4,
      "roundNumber": 3
    }
  },
  "meta": {
    "requestId": "req_123"
  }
}
```

---

# 2. Core resource model

## Tournament

Top-level event.

## Section

Optional subdivision of a tournament.

## Player

A person.

## Entry

The ranked/scored participant:

* `pair` entry in pairs tournaments
* `individual` entry in singles tournaments

## Round

A playable round.

## Table assignment

A table in a round with board range.

## Table seat

A seat in that table assignment:

* N
* S
* E
* W

## Board result

One played result for one board at one table in one round.

## Standing

Ranking snapshot by entry.

---

# 3. Shared enums

## Tournament type

```json
"pairs" | "individual"
```

## Entry type

```json
"pair" | "individual"
```

## Seat

```json
"N" | "S" | "E" | "W"
```

## Compass group

```json
"NS" | "EW"
```

## Tournament status

```json
"draft" | "check_in_open" | "ready" | "in_progress" | "paused" | "completed" | "cancelled"
```

## Round status

```json
"scheduled" | "open" | "closed"
```

## Board result status

```json
"entered" | "pending_confirmation" | "confirmed" | "disputed" | "adjusted" | "void"
```

---

# 4. Tournament setup endpoints

## POST /tournaments

Create a tournament.

### Request

```json
{
  "name": "Thursday Evening Duplicate",
  "venue": "Community Hall",
  "startsAt": "2026-04-02T18:30:00Z",
  "timezone": "Europe/Oslo",
  "tournamentType": "individual",
  "scoringMethod": "matchpoints",
  "movementType": "individual",
  "boardsPerRound": 3,
  "numberOfRounds": 8,
  "totalBoards": 24,
  "confirmationRequired": true,
  "liveStandingsVisible": true
}
```

### Response

```json
{
  "data": {
    "tournamentId": "t_1001",
    "status": "draft"
  },
  "meta": {
    "requestId": "req_1"
  }
}
```

## GET /tournaments/{tournamentId}

Return tournament metadata.

### Response

```json
{
  "data": {
    "tournamentId": "t_1001",
    "name": "Thursday Evening Duplicate",
    "venue": "Community Hall",
    "startsAt": "2026-04-02T18:30:00Z",
    "timezone": "Europe/Oslo",
    "status": "draft",
    "tournamentType": "individual",
    "scoringMethod": "matchpoints",
    "movementType": "individual",
    "boardsPerRound": 3,
    "numberOfRounds": 8,
    "totalBoards": 24,
    "confirmationRequired": true,
    "liveStandingsVisible": true
  },
  "meta": {
    "requestId": "req_2"
  }
}
```

## PATCH /tournaments/{tournamentId}

Update settings before tournament start.

### Request

```json
{
  "venue": "Main Club Room",
  "liveStandingsVisible": false
}
```

---

# 5. Section endpoints

## POST /tournaments/{tournamentId}/sections

Create section.

### Request

```json
{
  "name": "Open"
}
```

## GET /tournaments/{tournamentId}/sections

List sections.

### Response

```json
{
  "data": [
    {
      "sectionId": "s_1",
      "name": "Open",
      "sectionOrder": 1
    }
  ],
  "meta": {
    "requestId": "req_3"
  }
}
```

---

# 6. Registration and entry endpoints

# 6.1 Player creation/search

## POST /players

Create a player record.

### Request

```json
{
  "fullName": "Alice Wong",
  "email": "alice@example.com",
  "phone": "+4712345678",
  "memberId": "12345"
}
```

## GET /players/{playerId}

Return player details.

---

# 6.2 Entry endpoints

## POST /tournaments/{tournamentId}/entries

Create an entry.

This endpoint works for both tournament types.

### Pairs request

```json
{
  "entryType": "pair",
  "sectionId": "s_1",
  "members": [
    {
      "playerId": "pl_101",
      "memberOrder": 1,
      "isPrimaryContact": true
    },
    {
      "playerId": "pl_102",
      "memberOrder": 2,
      "isPrimaryContact": false
    }
  ]
}
```

### Individual request

```json
{
  "entryType": "individual",
  "sectionId": "s_1",
  "members": [
    {
      "playerId": "pl_201",
      "memberOrder": 1,
      "isPrimaryContact": true
    }
  ]
}
```

### Validation rules

* if tournament type is `pairs`, `entryType` must be `pair`
* if tournament type is `individual`, `entryType` must be `individual`
* pair entries must have exactly 2 members
* individual entries must have exactly 1 member

### Response

```json
{
  "data": {
    "entryId": "e_3001",
    "entryType": "individual",
    "entryNumber": null,
    "registrationStatus": "registered",
    "checkInStatus": "not_checked_in"
  },
  "meta": {
    "requestId": "req_4"
  }
}
```

## GET /tournaments/{tournamentId}/entries

List entries.

### Query params

* `sectionId`
* `registrationStatus`
* `checkInStatus`
* `entryType`

### Response

```json
{
  "data": [
    {
      "entryId": "e_3001",
      "entryType": "individual",
      "entryNumber": 7,
      "displayName": "Alice Wong",
      "registrationStatus": "registered",
      "checkInStatus": "checked_in",
      "members": [
        {
          "playerId": "pl_201",
          "fullName": "Alice Wong"
        }
      ]
    }
  ],
  "meta": {
    "requestId": "req_5"
  }
}
```

## GET /tournaments/{tournamentId}/entries/{entryId}

Get one entry.

## PATCH /tournaments/{tournamentId}/entries/{entryId}

Update entry metadata.

### Example request

```json
{
  "displayName": "Alice Wong / Bob Tan",
  "notes": "Late arrival"
}
```

## DELETE /tournaments/{tournamentId}/entries/{entryId}

Withdraw or remove entry before event start.

Prefer soft deletion in implementation.

---

# 7. Check-in and phone access endpoints

## POST /tournaments/{tournamentId}/access-tokens

Create join token for player or entry.

### Request

```json
{
  "playerId": "pl_201"
}
```

### Response

```json
{
  "data": {
    "tokenId": "tok_1",
    "expiresAt": "2026-04-02T20:00:00Z"
  },
  "meta": {
    "requestId": "req_6"
  }
}
```

## POST /tournaments/{tournamentId}/join

Exchange token for player session.

### Request

```json
{
  "token": "raw-magic-link-token"
}
```

### Response

```json
{
  "data": {
    "sessionToken": "session_jwt_or_similar",
    "player": {
      "playerId": "pl_201",
      "fullName": "Alice Wong"
    },
    "entry": {
      "entryId": "e_3001",
      "entryType": "individual",
      "entryNumber": 7
    },
    "tournament": {
      "tournamentId": "t_1001",
      "name": "Thursday Evening Duplicate",
      "status": "check_in_open"
    }
  },
  "meta": {
    "requestId": "req_7"
  }
}
```

## POST /tournaments/{tournamentId}/check-in

Check in the current player’s entry.

### Request

```json
{
  "entryId": "e_3001"
}
```

### Response

```json
{
  "data": {
    "entryId": "e_3001",
    "checkInStatus": "checked_in"
  },
  "meta": {
    "requestId": "req_8"
  }
}
```

## POST /tournaments/{tournamentId}/director/check-in

Director check-in override.

### Request

```json
{
  "entryId": "e_3001",
  "checkInStatus": "checked_in"
}
```

---

# 8. Movement and seating endpoints

# 8.1 Generate movement

## POST /tournaments/{tournamentId}/movement/generate

Generate movement and seating.

This should produce rounds, table assignments, and table seats.

### Pairs request

```json
{
  "sectionId": "s_1",
  "movementType": "mitchell",
  "entryIds": ["e_1", "e_2", "e_3", "e_4", "e_5", "e_6", "e_7", "e_8"],
  "boardsPerRound": 3,
  "numberOfRounds": 7
}
```

### Individual request

```json
{
  "sectionId": "s_1",
  "movementType": "individual",
  "entryIds": ["e_101", "e_102", "e_103", "e_104", "e_105", "e_106", "e_107", "e_108"],
  "boardsPerRound": 3,
  "numberOfRounds": 7,
  "constraints": {
    "avoidRepeatPartners": true,
    "avoidRepeatOpponents": true
  }
}
```

### Response

```json
{
  "data": {
    "roundsGenerated": 7,
    "tablesPerRound": 2,
    "published": false
  },
  "meta": {
    "requestId": "req_9"
  }
}
```

# 8.2 Read movement

## GET /tournaments/{tournamentId}/movement

Return complete generated movement.

### Query params

* `sectionId`

### Response

```json
{
  "data": {
    "sectionId": "s_1",
    "rounds": [
      {
        "roundNumber": 1,
        "tables": [
          {
            "tableNumber": 1,
            "boardStart": 1,
            "boardEnd": 3,
            "seats": [
              {
                "seat": "N",
                "playerId": "pl_201",
                "playerName": "Alice Wong",
                "entryId": "e_201",
                "entryDisplayName": "Alice Wong"
              },
              {
                "seat": "S",
                "playerId": "pl_202",
                "playerName": "Bob Tan",
                "entryId": "e_202",
                "entryDisplayName": "Bob Tan"
              },
              {
                "seat": "E",
                "playerId": "pl_203",
                "playerName": "Carol Ng",
                "entryId": "e_203",
                "entryDisplayName": "Carol Ng"
              },
              {
                "seat": "W",
                "playerId": "pl_204",
                "playerName": "David Li",
                "entryId": "e_204",
                "entryDisplayName": "David Li"
              }
            ]
          }
        ]
      }
    ]
  },
  "meta": {
    "requestId": "req_10"
  }
}
```

## POST /tournaments/{tournamentId}/movement/publish

Publish seating to players.

### Request

```json
{
  "sectionId": "s_1"
}
```

### Response

```json
{
  "data": {
    "published": true,
    "publishedAt": "2026-04-02T18:25:00Z"
  },
  "meta": {
    "requestId": "req_11"
  }
}
```

## PATCH /tournaments/{tournamentId}/movement/tables/{tableAssignmentId}/seats

Manual seat override.

### Request

```json
{
  "seats": [
    {
      "seat": "N",
      "playerId": "pl_201",
      "entryId": "e_201"
    },
    {
      "seat": "S",
      "playerId": "pl_205",
      "entryId": "e_205"
    },
    {
      "seat": "E",
      "playerId": "pl_203",
      "entryId": "e_203"
    },
    {
      "seat": "W",
      "playerId": "pl_204",
      "entryId": "e_204"
    }
  ],
  "reason": "Substitute player inserted"
}
```

---

# 9. Round lifecycle endpoints

## GET /tournaments/{tournamentId}/rounds

List rounds.

## GET /tournaments/{tournamentId}/rounds/{roundNumber}

Get one round.

### Response

```json
{
  "data": {
    "roundNumber": 3,
    "status": "open",
    "openedAt": "2026-04-02T19:10:00Z",
    "timerStartedAt": "2026-04-02T19:10:00Z",
    "timerDurationSeconds": 1260
  },
  "meta": {
    "requestId": "req_12"
  }
}
```

## POST /tournaments/{tournamentId}/rounds/{roundNumber}/open

Open a round.

### Request

```json
{
  "timerDurationSeconds": 1260
}
```

## POST /tournaments/{tournamentId}/rounds/{roundNumber}/close

Close a round.

## POST /tournaments/{tournamentId}/rounds/{roundNumber}/pause

Pause active round timer.

## POST /tournaments/{tournamentId}/rounds/{roundNumber}/resume

Resume timer.

---

# 10. Player-facing “where do I go now” endpoints

## GET /tournaments/{tournamentId}/me

Returns current player context.

### Response for pairs tournament

```json
{
  "data": {
    "player": {
      "playerId": "pl_101",
      "fullName": "Alice Wong"
    },
    "entry": {
      "entryId": "e_1",
      "entryType": "pair",
      "entryNumber": 3,
      "displayName": "Alice Wong / Bob Tan"
    },
    "tournament": {
      "tournamentId": "t_2001",
      "status": "in_progress",
      "tournamentType": "pairs"
    },
    "currentAssignment": {
      "roundNumber": 2,
      "tableNumber": 4,
      "seat": "N",
      "compassGroup": "NS",
      "boards": [4, 5, 6],
      "partner": {
        "playerId": "pl_102",
        "fullName": "Bob Tan"
      },
      "opponents": [
        {
          "playerId": "pl_103",
          "fullName": "Carol Ng",
          "seat": "E"
        },
        {
          "playerId": "pl_104",
          "fullName": "David Li",
          "seat": "W"
        }
      ]
    }
  },
  "meta": {
    "requestId": "req_13"
  }
}
```

### Response for individual tournament

```json
{
  "data": {
    "player": {
      "playerId": "pl_201",
      "fullName": "Alice Wong"
    },
    "entry": {
      "entryId": "e_201",
      "entryType": "individual",
      "entryNumber": 7,
      "displayName": "Alice Wong"
    },
    "tournament": {
      "tournamentId": "t_1001",
      "status": "in_progress",
      "tournamentType": "individual"
    },
    "currentAssignment": {
      "roundNumber": 3,
      "tableNumber": 2,
      "seat": "S",
      "compassGroup": "NS",
      "boards": [7, 8, 9],
      "partner": {
        "playerId": "pl_205",
        "fullName": "Eva Berg",
        "seat": "N"
      },
      "opponents": [
        {
          "playerId": "pl_206",
          "fullName": "Frank Olsen",
          "seat": "E"
        },
        {
          "playerId": "pl_207",
          "fullName": "Gina Lund",
          "seat": "W"
        }
      ]
    }
  },
  "meta": {
    "requestId": "req_14"
  }
}
```

## GET /tournaments/{tournamentId}/my-rounds/current

Returns only active round assignment plus board status summary.

## GET /tournaments/{tournamentId}/my-history

Return player’s historical rounds, seats, partners, opponents, and scores.

This is especially important for individual events.

---

# 11. Board result submission endpoints

# 11.1 Submit board result

## POST /tournaments/{tournamentId}/board-results

Submit one board result for a table.

The submitting player must be seated at that table in that round.

### Request

```json
{
  "roundNumber": 3,
  "tableNumber": 2,
  "boardNumber": 8,
  "contractLevel": 4,
  "contractStrain": "H",
  "doubledState": "undoubled",
  "declarerDirection": "S",
  "trickDelta": 1
}
```

### Response

```json
{
  "data": {
    "boardResultId": "br_9001",
    "roundNumber": 3,
    "tableNumber": 2,
    "boardNumber": 8,
    "calculatedRawScore": 650,
    "status": "pending_confirmation",
    "scoreDirection": "NS",
    "affectedEntries": [
      {
        "entryId": "e_201",
        "entryType": "individual"
      },
      {
        "entryId": "e_205",
        "entryType": "individual"
      },
      {
        "entryId": "e_206",
        "entryType": "individual"
      },
      {
        "entryId": "e_207",
        "entryType": "individual"
      }
    ]
  },
  "meta": {
    "requestId": "req_15"
  }
}
```

# 11.2 Read board result

## GET /tournaments/{tournamentId}/board-results/{boardResultId}

Return one board result with confirmation state and affected entries.

### Response

```json
{
  "data": {
    "boardResultId": "br_9001",
    "roundNumber": 3,
    "tableNumber": 2,
    "boardNumber": 8,
    "contractLevel": 4,
    "contractStrain": "H",
    "doubledState": "undoubled",
    "declarerDirection": "S",
    "trickDelta": 1,
    "calculatedRawScore": 650,
    "status": "pending_confirmation",
    "enteredByPlayerId": "pl_201",
    "entryMappings": [
      {
        "entryId": "e_201",
        "seat": "S",
        "compassGroup": "NS",
        "scoreDirection": "NS"
      },
      {
        "entryId": "e_205",
        "seat": "N",
        "compassGroup": "NS",
        "scoreDirection": "NS"
      },
      {
        "entryId": "e_206",
        "seat": "E",
        "compassGroup": "EW",
        "scoreDirection": "EW"
      },
      {
        "entryId": "e_207",
        "seat": "W",
        "compassGroup": "EW",
        "scoreDirection": "EW"
      }
    ]
  },
  "meta": {
    "requestId": "req_16"
  }
}
```

# 11.3 Confirm board result

## POST /tournaments/{tournamentId}/board-results/{boardResultId}/confirm

Confirm submitted result.

Recommended policy:

* confirmer must be another seated player at the table
* optionally require confirmer from the opposing side

### Request

```json
{
  "decision": "confirm"
}
```

### Response

```json
{
  "data": {
    "boardResultId": "br_9001",
    "status": "confirmed",
    "confirmedByPlayerId": "pl_206",
    "confirmedAt": "2026-04-02T19:27:00Z"
  },
  "meta": {
    "requestId": "req_17"
  }
}
```

# 11.4 Dispute board result

## POST /tournaments/{tournamentId}/board-results/{boardResultId}/dispute

### Request

```json
{
  "decision": "dispute",
  "reason": "Contract should be 4S by South, not 4H by South."
}
```

### Response

```json
{
  "data": {
    "boardResultId": "br_9001",
    "status": "disputed"
  },
  "meta": {
    "requestId": "req_18"
  }
}
```

# 11.5 Edit board result before confirmation

## PATCH /tournaments/{tournamentId}/board-results/{boardResultId}

Allow limited edits before confirmation or by director after reopening.

### Request

```json
{
  "contractStrain": "S"
}
```

---

# 12. Result query endpoints

## GET /tournaments/{tournamentId}/board-results

List board results.

### Query params

* `roundNumber`
* `tableNumber`
* `boardNumber`
* `status`
* `entryId`
* `playerId`

### Example

```http
GET /api/v1/tournaments/t_1001/board-results?roundNumber=3&tableNumber=2
```

## GET /tournaments/{tournamentId}/my-board-results

Return results relevant to current player.

For pairs:

* all results involving the pair entry

For individual:

* all results involving the player’s individual entry

---

# 13. Standings endpoints

# 13.1 Current standings

## GET /tournaments/{tournamentId}/standings

Return current standings by entry.

### Query params

* `sectionId`
* `roundNumber`
* `finalOnly`

### Pairs response

```json
{
  "data": {
    "basis": {
      "tournamentType": "pairs",
      "rankingUnit": "entry"
    },
    "rows": [
      {
        "rank": 1,
        "entryId": "e_1",
        "entryType": "pair",
        "entryNumber": 3,
        "displayName": "Alice Wong / Bob Tan",
        "matchpoints": 42.5,
        "percentage": 59.03,
        "boardsCounted": 18
      }
    ]
  },
  "meta": {
    "requestId": "req_19"
  }
}
```

### Individual response

```json
{
  "data": {
    "basis": {
      "tournamentType": "individual",
      "rankingUnit": "entry"
    },
    "rows": [
      {
        "rank": 1,
        "entryId": "e_201",
        "entryType": "individual",
        "entryNumber": 7,
        "displayName": "Alice Wong",
        "matchpoints": 46.0,
        "percentage": 63.89,
        "boardsCounted": 18
      }
    ]
  },
  "meta": {
    "requestId": "req_20"
  }
}
```

# 13.2 Personal standing

## GET /tournaments/{tournamentId}/my-standing

Return the current player's own standing plus nearby ranks.

### Response

```json
{
  "data": {
    "self": {
      "rank": 4,
      "entryId": "e_201",
      "displayName": "Alice Wong",
      "matchpoints": 39.5,
      "percentage": 54.86
    },
    "neighbors": [
      {
        "rank": 3,
        "entryId": "e_205",
        "displayName": "Eva Berg",
        "percentage": 55.10
      },
      {
        "rank": 5,
        "entryId": "e_206",
        "displayName": "Frank Olsen",
        "percentage": 54.20
      }
    ]
  },
  "meta": {
    "requestId": "req_21"
  }
}
```

# 13.3 Standing history

## GET /tournaments/{tournamentId}/standings/history

Return standing snapshots by round.

Useful for trend charts.

---

# 14. Director operations endpoints

## GET /tournaments/{tournamentId}/director/dashboard

Live operational view.

### Response

```json
{
  "data": {
    "tournamentStatus": "in_progress",
    "currentRound": 3,
    "roundStatus": "open",
    "tablesOpen": 8,
    "missingScores": 5,
    "pendingConfirmations": 2,
    "disputedResults": 1,
    "checkedInEntries": 16,
    "activeEntries": 16
  },
  "meta": {
    "requestId": "req_22"
  }
}
```

## GET /tournaments/{tournamentId}/director/missing-scores

List missing board submissions.

## GET /tournaments/{tournamentId}/director/disputes

List disputed board results.

## POST /tournaments/{tournamentId}/director/board-results/{boardResultId}/override

Director override or adjustment.

### Request

```json
{
  "status": "adjusted",
  "adjustmentType": "average_plus",
  "reason": "Board fouled before completion."
}
```

### Alternative assigned score request

```json
{
  "status": "adjusted",
  "adjustmentType": "assigned_score",
  "assignedNsScore": 620,
  "assignedEwScore": -620,
  "reason": "Director ruling after claim dispute."
}
```

### Response

```json
{
  "data": {
    "boardResultId": "br_9001",
    "status": "adjusted"
  },
  "meta": {
    "requestId": "req_23"
  }
}
```

## POST /tournaments/{tournamentId}/director/entries/{entryId}/move

Move an entry or its player(s).

This is primarily useful in pairs events for pair relocation and in individual events for reseating.

### Request

```json
{
  "roundNumber": 4,
  "tableNumber": 5,
  "seat": "W",
  "reason": "Player substitution"
}
```

## POST /tournaments/{tournamentId}/director/messages

Broadcast or target message.

### Request

```json
{
  "targetType": "table",
  "targetTableNumber": 4,
  "messageText": "Please call the director."
}
```

## POST /tournaments/{tournamentId}/finalize

Finalize the tournament.

### Response

```json
{
  "data": {
    "tournamentId": "t_1001",
    "status": "completed",
    "finalizedAt": "2026-04-02T22:15:00Z"
  },
  "meta": {
    "requestId": "req_24"
  }
}
```

---

# 15. Pair-specific and individual-specific convenience endpoints

These are optional but useful.

## GET /tournaments/{tournamentId}/entries/{entryId}/members

Return entry members.

Pairs: two members
Individual: one member

## GET /tournaments/{tournamentId}/players/{playerId}/seat-history

Important for individual tournaments.

Returns round-by-round:

* table
* seat
* partner
* opponents
* boards
* score summary

## GET /tournaments/{tournamentId}/entries/{entryId}/scorecard

Entry-centric scorecard.

Pairs:

* pair’s board-by-board results

Individual:

* player’s board-by-board results across rotating partnerships

---

# 16. Real-time event spec

Use WebSocket or Server-Sent Events.

## Player subscription endpoint

```http
GET /api/v1/tournaments/{tournamentId}/events/stream
```

## Event types

```json
"tournament.updated"
"checkin.updated"
"movement.published"
"round.opened"
"round.closed"
"round.paused"
"board_result.entered"
"board_result.confirmation_requested"
"board_result.confirmed"
"board_result.disputed"
"board_result.adjusted"
"standings.updated"
"director.message"
```

## Example: round opened

```json
{
  "type": "round.opened",
  "timestamp": "2026-04-02T19:10:00Z",
  "payload": {
    "roundNumber": 3
  }
}
```

## Example: player assignment changed

```json
{
  "type": "movement.published",
  "timestamp": "2026-04-02T19:09:00Z",
  "payload": {
    "roundNumber": 3,
    "tableNumber": 2,
    "seat": "S",
    "boards": [7, 8, 9]
  }
}
```

## Example: standings updated

```json
{
  "type": "standings.updated",
  "timestamp": "2026-04-02T19:27:30Z",
  "payload": {
    "roundNumber": 3,
    "isProvisional": true
  }
}
```

---

# 17. Validation rules by tournament type

## Pairs tournament

* tournament type must be `pairs`
* all entries must be `pair`
* each entry must have exactly 2 members
* per table, seats N and S must belong to same entry
* per table, seats E and W must belong to same entry
* board result affects exactly 2 scoring entries

## Individual tournament

* tournament type must be `individual`
* all entries must be `individual`
* each entry must have exactly 1 member
* each seat at a table must map to a distinct entry
* board result affects exactly 4 scoring entries
* standings aggregate by player entry across changing partnerships

---

# 18. Recommended endpoint behavior differences

The API should keep the same path structure and let the server enforce format-specific rules.

## Example: POST /board-results

Same request for both formats.

Server differences:

* identifies seated players from round/table/board
* maps result to entries
* in pairs: creates 2 affected entry mappings
* in individual: creates 4 affected entry mappings

## Example: GET /me

Same endpoint for both formats.

Server differences:

* in pairs: partner is fixed event member
* in individual: partner is round-specific from seating

## Example: GET /standings

Same endpoint for both formats.

Server differences:

* ranking rows are always entries
* display names differ by entry type

---

# 19. Recommended internal service split

Even if the public API is unified, the backend should separate responsibilities:

* **Registration service**

  * players, entries, check-in
* **Movement service**

  * rounds, tables, seats
* **Scoring service**

  * raw score calculation, board result mapping
* **Standings service**

  * matchpoints, percentages, ranking snapshots
* **Realtime service**

  * player notifications and director events

That keeps individual-tournament partner rotation logic out of the controller layer.

---

# 20. Suggested OpenAPI-friendly schemas

## Entry

```json
{
  "entryId": "e_201",
  "entryType": "individual",
  "entryNumber": 7,
  "displayName": "Alice Wong",
  "members": [
    {
      "playerId": "pl_201",
      "fullName": "Alice Wong"
    }
  ]
}
```

## Seat assignment

```json
{
  "seat": "S",
  "playerId": "pl_201",
  "playerName": "Alice Wong",
  "entryId": "e_201",
  "entryDisplayName": "Alice Wong"
}
```

## Board result

```json
{
  "boardResultId": "br_9001",
  "roundNumber": 3,
  "tableNumber": 2,
  "boardNumber": 8,
  "contractLevel": 4,
  "contractStrain": "H",
  "doubledState": "undoubled",
  "declarerDirection": "S",
  "trickDelta": 1,
  "calculatedRawScore": 650,
  "status": "confirmed"
}
```

## Standing row

```json
{
  "rank": 1,
  "entryId": "e_201",
  "entryType": "individual",
  "entryNumber": 7,
  "displayName": "Alice Wong",
  "matchpoints": 46.0,
  "percentage": 63.89,
  "boardsCounted": 18
}
```

---

# 21. Recommended additions not to skip

These are especially valuable for individual tournaments:

* `GET /my-history`
* `GET /players/{playerId}/seat-history`
* `GET /board-results?playerId=...`
* explicit round seating payloads with partner/opponent names
* audit trail on manual seat moves and director score overrides

Without those, individual events become much harder to explain to players and directors.

---

# 22. Minimal MVP endpoint set

If you want the smallest version that still supports both formats, build these first:

* `POST /tournaments`
* `POST /tournaments/{id}/entries`
* `POST /tournaments/{id}/join`
* `POST /tournaments/{id}/check-in`
* `POST /tournaments/{id}/movement/generate`
* `POST /tournaments/{id}/movement/publish`
* `POST /tournaments/{id}/rounds/{round}/open`
* `GET /tournaments/{id}/me`
* `POST /tournaments/{id}/board-results`
* `POST /tournaments/{id}/board-results/{id}/confirm`
* `POST /tournaments/{id}/board-results/{id}/dispute`
* `GET /tournaments/{id}/standings`
* `GET /tournaments/{id}/director/dashboard`
* `POST /tournaments/{id}/director/board-results/{id}/override`
* `POST /tournaments/{id}/finalize`

That is enough to run real events in both formats.

The next best follow-up is a full OpenAPI 3.1 YAML document for these endpoints.
