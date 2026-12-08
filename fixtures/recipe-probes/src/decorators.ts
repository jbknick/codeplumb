// http-decorator: positives on lines 8 and 11; negative on line 14.
declare function Get(path?: string): MethodDecorator;
declare function Mark(path: string): MethodDecorator;
declare function Cached(key: string): MethodDecorator;

export class Items {
  @Get("/items")
  list() {}

  @Mark("/custom")
  custom() {}

  @Cached("items")
  cached() {}
}
