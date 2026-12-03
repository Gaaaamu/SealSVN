import type {
  UiPreferenceKey,
  UiPreferenceValue,
  UiPreferences,
} from "../types.js";

export interface UiPreferenceTransactionTicket {
  readonly id: number;
  readonly key: UiPreferenceKey;
  readonly value: UiPreferenceValue;
}

export type UiPreferencePublication =
  | {
      publish: true;
      preferences: UiPreferences;
    }
  | {
      publish: false;
    };

export type UiPreferenceFailure = UiPreferencePublication & {
  reportError: boolean;
};

export interface UiPreferenceTransactionStart {
  ticket: UiPreferenceTransactionTicket;
  preferences: UiPreferences;
}

/**
 * Keeps the last server-confirmed preference snapshot separate from optimistic
 * UI intent. Server responses may replace the canonical snapshot, while newer
 * pending intents are always projected back over it.
 */
export class UiPreferenceTransactions {
  readonly #latestByKey = new Map<UiPreferenceKey, UiPreferenceTransactionTicket>();
  #canonical: UiPreferences;
  #nextId = 1;
  #disposed = false;

  constructor(initialPreferences: UiPreferences) {
    this.#canonical = { ...initialPreferences };
  }

  bootstrap(preferences: UiPreferences): UiPreferencePublication {
    if (this.#disposed) return { publish: false };
    this.#canonical = { ...preferences };
    this.#latestByKey.clear();
    return {
      publish: true,
      preferences: this.#project(),
    };
  }

  begin(key: UiPreferenceKey, value: UiPreferenceValue): UiPreferenceTransactionStart | undefined {
    if (this.#disposed) return undefined;
    const ticket = Object.freeze({
      id: this.#nextId,
      key,
      value,
    });
    this.#nextId += 1;
    this.#latestByKey.set(key, ticket);
    return {
      ticket,
      preferences: this.#project(),
    };
  }

  succeed(
    ticket: UiPreferenceTransactionTicket,
    canonicalPreferences: UiPreferences,
  ): UiPreferencePublication {
    if (this.#disposed) return { publish: false };
    this.#canonical = { ...canonicalPreferences };
    if (this.#latestByKey.get(ticket.key) === ticket) {
      this.#latestByKey.delete(ticket.key);
    }
    return {
      publish: true,
      preferences: this.#project(),
    };
  }

  fail(ticket: UiPreferenceTransactionTicket): UiPreferenceFailure {
    if (this.#disposed || this.#latestByKey.get(ticket.key) !== ticket) {
      return {
        publish: false,
        reportError: false,
      };
    }
    this.#latestByKey.delete(ticket.key);
    return {
      publish: true,
      preferences: this.#project(),
      reportError: true,
    };
  }

  dispose(): void {
    this.#disposed = true;
    this.#latestByKey.clear();
  }

  #project(): UiPreferences {
    const projected = { ...this.#canonical };
    for (const [key, ticket] of this.#latestByKey) {
      if (key === "locale") projected.locale = ticket.value as UiPreferences["locale"];
      else projected[key] = ticket.value as boolean;
    }
    return projected;
  }
}
