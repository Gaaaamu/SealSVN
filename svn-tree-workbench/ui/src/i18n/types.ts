import enUS from "../../../locales/en-US.json" with { type: "json" };

type Join<Key extends string, Suffix extends string> = Key extends "" ? Suffix : `${Key}.${Suffix}`;

export type MessageKeyOf<Value, Prefix extends string = ""> = Value extends string
  ? Prefix
  : Value extends Record<string, unknown>
    ? { [Key in keyof Value & string]: MessageKeyOf<Value[Key], Join<Prefix, Key>> }[keyof Value & string]
    : never;

export type MessageKey = MessageKeyOf<typeof enUS>;
