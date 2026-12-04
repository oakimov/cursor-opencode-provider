/**
 * Last-known Cursor prices and context windows.
 *
 * Source: src/pricing-data.ts on main at
 * ca3ea45cda97feca9338ce049434da1a58c734f1, the commit before the docs move
 * dropped these rows. The current Grok Build docs no longer publish them.
 * generate:pricing copies a retained value only when the docs omit that id.
 * A price or window the docs publish replaces it. Do not delete this table
 * to match the docs; the next refresh reads it.
 *
 * Prices: the 18 GPT-5.x ids that are still served and no longer have a docs
 * row, including Fast entries and long-context tiers.
 * Context windows: every window that docs move dropped.
 */

export const RETAINED_PRICING_COMMIT = "ca3ea45cda97feca9338ce049434da1a58c734f1" as const

export const RETAINED_CURSOR_COSTS = {
  "gpt-5-mini": {
    "input": 0.25,
    "output": 2,
    "cache_read": 0.025
  },
  "gpt-5.1": {
    "input": 1.25,
    "output": 10,
    "cache_read": 0.125
  },
  "gpt-5.2": {
    "input": 1.75,
    "output": 14,
    "cache_read": 0.175
  },
  "gpt-5.2-fast": {
    "input": 3.5,
    "output": 28,
    "cache_read": 0.35
  },
  "gpt-5.3-codex": {
    "input": 1.75,
    "output": 14,
    "cache_read": 0.175
  },
  "gpt-5.3-codex-fast": {
    "input": 3.5,
    "output": 28,
    "cache_read": 0.35
  },
  "gpt-5.4": {
    "input": 2.5,
    "output": 15,
    "cache_read": 0.25,
    "tiers": [
      {
        "tier": {
          "type": "context",
          "size": 272000
        },
        "input": 5,
        "output": 22.5,
        "cache_read": 0.25
      }
    ]
  },
  "gpt-5.4-fast": {
    "input": 5,
    "output": 30,
    "cache_read": 0.5
  },
  "gpt-5.4-mini": {
    "input": 0.75,
    "output": 4.5,
    "cache_read": 0.075
  },
  "gpt-5.4-nano": {
    "input": 0.2,
    "output": 1.25,
    "cache_read": 0.02
  },
  "gpt-5.5": {
    "input": 5,
    "output": 30,
    "cache_read": 0.5,
    "tiers": [
      {
        "tier": {
          "type": "context",
          "size": 272000
        },
        "input": 10,
        "output": 45,
        "cache_read": 1
      }
    ]
  },
  "gpt-5.5-fast": {
    "input": 12.5,
    "output": 75,
    "cache_read": 1.25
  },
  "gpt-5.6-luna": {
    "input": 0.2,
    "output": 1.2,
    "cache_read": 0.02,
    "cache_write": 0.25,
    "tiers": [
      {
        "tier": {
          "type": "context",
          "size": 272000
        },
        "input": 0.4,
        "output": 1.8,
        "cache_read": 0.04,
        "cache_write": 0.5
      }
    ]
  },
  "gpt-5.6-luna-fast": {
    "input": 0.4,
    "output": 2.4,
    "cache_read": 0.04,
    "cache_write": 0.5,
    "tiers": [
      {
        "tier": {
          "type": "context",
          "size": 272000
        },
        "input": 0.8,
        "output": 3.6,
        "cache_read": 0.08,
        "cache_write": 1
      }
    ]
  },
  "gpt-5.6-sol": {
    "input": 4,
    "output": 20,
    "cache_read": 0.4,
    "cache_write": 5,
    "tiers": [
      {
        "tier": {
          "type": "context",
          "size": 272000
        },
        "input": 8,
        "output": 30,
        "cache_read": 0.8,
        "cache_write": 10
      }
    ]
  },
  "gpt-5.6-sol-fast": {
    "input": 8,
    "output": 40,
    "cache_read": 0.8,
    "cache_write": 10,
    "tiers": [
      {
        "tier": {
          "type": "context",
          "size": 272000
        },
        "input": 16,
        "output": 60,
        "cache_read": 1.6,
        "cache_write": 20
      }
    ]
  },
  "gpt-5.6-terra": {
    "input": 2,
    "output": 12,
    "cache_read": 0.2,
    "cache_write": 2.5,
    "tiers": [
      {
        "tier": {
          "type": "context",
          "size": 272000
        },
        "input": 4,
        "output": 18,
        "cache_read": 0.4,
        "cache_write": 5
      }
    ]
  },
  "gpt-5.6-terra-fast": {
    "input": 4,
    "output": 24,
    "cache_read": 0.4,
    "cache_write": 5,
    "tiers": [
      {
        "tier": {
          "type": "context",
          "size": 272000
        },
        "input": 8,
        "output": 36,
        "cache_read": 0.8,
        "cache_write": 10
      }
    ]
  }
} as const

export const RETAINED_CURSOR_CONTEXTS = {
  "claude-opus-4-5": {
    "maxContext": 200000,
    "maxContextForMaxMode": 200000
  },
  "claude-opus-4-6": {
    "maxContext": 200000,
    "maxContextForMaxMode": 1000000
  },
  "claude-opus-4-7": {
    "maxContext": 300000,
    "maxContextForMaxMode": 1000000
  },
  "claude-sonnet-4": {
    "maxContext": 200000,
    "maxContextForMaxMode": 1000000
  },
  "claude-sonnet-4-5": {
    "maxContext": 200000,
    "maxContextForMaxMode": 1000000
  },
  "claude-sonnet-4-6": {
    "maxContext": 200000,
    "maxContextForMaxMode": 1000000
  },
  "deepseek-v41-flash-1017": {
    "maxContext": 1000000
  },
  "gemini-2.5-flash": {
    "maxContext": 200000,
    "maxContextForMaxMode": 1000000
  },
  "gemini-3.5-flash": {
    "maxContext": 200000,
    "maxContextForMaxMode": 1000000
  },
  "gemini-3.6-flash": {
    "maxContext": 200000,
    "maxContextForMaxMode": 1000000
  },
  "gemini-3.7-flash": {
    "maxContext": 200000,
    "maxContextForMaxMode": 1000000
  },
  "glm-5.2": {
    "maxContext": 200000
  },
  "gpt-5-mini": {
    "maxContext": 272000
  },
  "gpt-5.1": {
    "maxContext": 272000
  },
  "gpt-5.2": {
    "maxContext": 272000
  },
  "gpt-5.3-codex": {
    "maxContext": 272000
  },
  "gpt-5.4": {
    "maxContext": 272000,
    "maxContextForMaxMode": 1000000
  },
  "gpt-5.4-mini": {
    "maxContext": 272000
  },
  "gpt-5.4-nano": {
    "maxContext": 272000
  },
  "gpt-5.5": {
    "maxContext": 272000,
    "maxContextForMaxMode": 1000000
  },
  "gpt-5.6-luna": {
    "maxContext": 272000,
    "maxContextForMaxMode": 1000000
  },
  "gpt-5.6-sol": {
    "maxContext": 272000,
    "maxContextForMaxMode": 1000000
  },
  "gpt-5.6-terra": {
    "maxContext": 272000,
    "maxContextForMaxMode": 1000000
  },
  "kimi-k2.7-code": {
    "maxContext": 262000
  },
  "kimi-k3": {
    "maxContext": 200000,
    "maxContextForMaxMode": 1000000
  }
} as const
