/** The slots that have the same name for something, such as their group, found without going through all. */
export class SlotLists {
  private readonly lists = new Map<string, number[]>();
  /** The name each slot is listed under, and where it is in that list. */
  private readonly names: (string | undefined)[] = [];
  private readonly places: number[] = [];

  /** The slots of a name, in no order to count on. The list changes along with the store. */
  find(name: string): readonly number[] {
    return this.lists.get(name) ?? [];
  }

  /** Whether a slot is listed. */
  has(slot: number): boolean {
    return this.names[slot] !== undefined;
  }

  /** List a slot under a name, and no longer under the one it had. */
  put(slot: number, name: string): void {
    if (this.names[slot] === name) return;
    this.drop(slot);
    let list = this.lists.get(name);
    if (!list) this.lists.set(name, list = []);
    this.names[slot] = name;
    this.places[slot] = list.push(slot) - 1;
  }

  /** List a slot no longer. The last of its list takes its place there. */
  drop(slot: number): void {
    const name = this.names[slot], list = name === undefined ? undefined : this.lists.get(name);
    if (name === undefined || !list) return;
    const last = list[list.length - 1], place = this.places[slot];
    list[place] = last;
    this.places[last] = place;
    list.length--;
    this.names[slot] = undefined;
    if (list.length === 0) this.lists.delete(name);
  }

  /** Have what is listed as one slot be listed as another, which isn't. */
  move(from: number, to: number): void {
    const name = this.names[from], list = name === undefined ? undefined : this.lists.get(name);
    if (!list) return;
    list[this.places[to] = this.places[from]] = to;
    this.names[to] = name;
    this.names[from] = undefined;
  }

  clear(): void {
    this.lists.clear();
    this.names.length = this.places.length = 0;
  }
}
