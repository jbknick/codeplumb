export class Words {
  raw = "a b";

  slice(): string {
    return "";
  }

  head(): string {
    return this.raw.slice(0, 1);
  }
}
