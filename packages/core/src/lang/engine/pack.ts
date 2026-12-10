import type { SymbolKind } from "../../types.js";
import type { DupThresholds } from "../index.js";

/**
 * A language pack (spec section 3, `lang/engine/` and `lang/packs/`): everything the shared engine needs to know about a
 * language: parsing, workspaces, token streams and both levels of call resolution. A pack is a typed constant; the engine
 * holds no language name and no node kind.
 * Node kinds and field names are those of the tree-sitter grammar the pack names in `grammar`.
 */

/** Where the parts of one declaration sit: a node kind and the grammar fields that hold its pieces. */
export interface DeclarationRule {
  /** Node kind of the declaration. */
  kind: string;
  /** Field holding the declared name. */
  name: string;
  /** Field holding the parameter list. */
  parameters: string;
  /** Field holding the result type. */
  result: string;
  /** Field holding the body, when the declaration has one. */
  body?: string;
  /** Field holding the receiver; a declaration with one is a method named `<receiver type>.<name>`. */
  receiver?: string;
  /** Field holding the declaration's own type parameters (`<T> T pick()`), or, when the grammar has none, the kind of the child that does. */
  generics?: string;
  /** Text appended to the declared name (`!` for a macro definition); a declaration with one has no signature. */
  nameSuffix?: string;
}

/**
 * Where the name of a workspace comes from: `pattern` (the first group of a match in the manifest, or in the first of
 * `files` that exists in the workspace's folder), `path` (the text of an element of an XML manifest, a slash-separated
 * path from the root element; `<path>@<attribute>` is the value of an attribute), `directory` (the name of the folder; of
 * the repo for the root) or `fileName` (the name of the manifest file without its extension).
 */
export type NameSource =
  | { pattern: RegExp; files?: readonly string[] }
  | { path: string }
  | { directory: true }
  | { fileName: true };

/**
 * The dependency names a manifest lists: a directive (single and block form) with the tokens its entries have, a global
 * `pattern` (the first group of every match, in the first group of `within` when it is given), an XML element or
 * configuration key `path` (one name per string it holds), or the `keys` of a configuration table. With `entry`, a name is
 * the first match of it in each string (`core>=1.0` is `core`), or the first group when it has one.
 */
export type DepsSource =
  | { directive: string; tokens: number }
  | { pattern: RegExp; within?: RegExp }
  | { path: string; entry?: RegExp }
  | { keys: string; entry?: RegExp };

/** One kind of manifest: the file names that have it, how it is read and what is read from it. */
export interface ManifestRule {
  /** File names, or patterns with `*` that match the name of a file (one workspace per folder that has one of them). */
  files: readonly string[];
  /** `text` is read with the patterns and directives below, `xml` with element paths, `toml` and `ini` with the dotted paths of their keys. */
  format: "text" | "xml" | "toml" | "ini";
  /** Quote characters around a value of a text manifest. */
  quotes: string;
  /** Removed from a text manifest before it is read. */
  comment: RegExp;
  /** Sources of the workspace name, tried in order; a manifest that gives no name is skipped. */
  name: readonly NameSource[];
  deps: DepsSource;
}

/**
 * Imports written as statements that list modules (`import a.b as c, d`) or names taken from a module
 * (`from m import a as b, c`, `from . import x`). A module is a dotted path; a relative one starts with the `relative`
 * character, once per level.
 */
export interface ModuleImportRules {
  /** `import a.b.c`, `import a.b as c`: the statement kind, the field of its entries, the kind of an entry that has an alias and the fields of that entry's path and alias. `binds` says which segment an entry without an alias names (`import a.b.c` brings in `a`). */
  plain: {
    kind: string;
    entries: string;
    aliased: string;
    path: string;
    alias: string;
    binds: "first" | "last";
  };
  /** `from m import a as b, *`: the statement kind, the field of the module, the field of the names (each a path, or an aliased entry with the same fields as above) and the kind of the child that stands for every name. */
  from: {
    kind: string;
    module: string;
    entries: string;
    aliased: string;
    path: string;
    alias: string;
    onDemand: string;
  };
  /** The character a relative module starts with (one per level up). */
  relative: string;
  /** Kinds of statements the search for imports goes through (the branches of a condition, a guarded import): an import in one of them counts. */
  through: readonly string[];
}

/** A declaration that is a type with a body of members of its own (a class, an interface, an enum, a record). */
export interface BodiedTypeRule {
  /** Node kind of the declaration. */
  kind: string;
  /** The symbol kind the declaration makes. */
  as: "class" | "interface" | "enum" | "type";
  /** Field holding the declared name. */
  name: string;
  /** Field holding the body that holds its members. */
  body: string;
  /** True when the declaration is a symbol only at the top of the file or in a module written in place, not in a type body (an associated type is no symbol). */
  topLevelOnly?: true;
}

/**
 * The rule for `exported`: `capital` is an upper-case first letter; `modifier` is a keyword among the modifiers of the
 * declaration (`node` is the kind of the children that hold them, the keyword being one of the children of each; `implicit` the
 * kinds of the bodies whose members are exported without one, `owners` the kinds of the declarations whose members are);
 * `underscore` is a name that does not start with `_`.
 */
export type ExportedRule =
  | { by: "capital" }
  | {
      by: "modifier";
      node: string;
      keywords: readonly string[];
      implicit: readonly string[];
      owners?: readonly string[];
    }
  | { by: "underscore" };

/** How the type a receiver or type expression names is found: `*S[T]` names `S`. */
export interface BaseTypeRule {
  /** Kinds of the node that holds the type's name. */
  names: readonly string[];
  /** Kinds that wrap a type and hold it as their first named child (pointer, parentheses). */
  wrappers: readonly string[];
  /** The kind of a generic instantiation and the field holding the generic type. */
  generic: { kind: string; field: string };
  /** Name used when the shape is not recognized. */
  unknown: string;
}

/**
 * What the flow resolver (level 3 of the call resolver, spec section 7) reads: the values that reach a name or an
 * attribute that has no declared type. Every edge it makes is `low`. Every entry names node kinds, fields and names: no
 * entry is a function.
 */
export interface FlowRules {
  /**
   * Kinds of declarations (those of `locals.declarations` and `vars.specs`) that, written without a type, give their name
   * the type of their value, and only for this resolver (`x = Foo()`). A call that names a type of the repo creates a
   * value of that type, also only for this resolver.
   */
  untyped: readonly string[];
  /** The name of the parameter of a method that stands for the value the method is called on. */
  self: string;
  /**
   * An assignment to an attribute of that value (`self.repo = Repo()`) in the initializer of the type (the method
   * `construction.initializer` names) says what type the attribute has: the kind of the assignment, the fields of its
   * target, its value and its optional type, and the kind and fields of the attribute access that is the target.
   */
  attribute: {
    kind: string;
    target: string;
    value: string;
    type: string;
    access: { kind: string; object: string; name: string };
  };
}

/**
 * What a call of a type does (level 2 of the call resolver, spec section 7): a type of the repo that is called runs a
 * method of its own, the initializer, which is the call's target. Only a type whose creation the declaration tells
 * completely is read: no edge for one that is created some other way.
 */
export interface ConstructionRules {
  /** The name of the method a call of a type runs. A type that does not declare it runs the one of its nearest base. */
  initializer: string;
  /** Names of methods that create the value themselves: a type that declares one, or has a base of the repo that does, is created some other way. */
  creators: readonly string[];
  /** Names of types outside the repo whose subclasses are created some other way (a value looked up, a mapping turned into a value). */
  special: readonly string[];
}

/** Where the decorators of a declaration sit, and which of them mark a function as one of several that stand for one declaration. */
export interface DecoratorRules {
  /** Kind of the node that holds a declaration and its decorators. */
  wrapper: string;
  /** Kind of each decorator in it; its first named child is the expression written after the mark. */
  entry: string;
  /** Names (the last segment of a qualified name) of the decorators that mark a declaration as a stub of the one declaration that has none of them. */
  overloads: readonly string[];
}

/** The call that stands for the base of the enclosing type, written without arguments about the type. */
export interface ParentRules {
  /** The name that is called (a bare name). */
  call: string;
  /** The field of the call that holds its arguments; a call that has any is not read. */
  arguments: string;
}

/**
 * Where the types of a language sit (level 2 of the call resolver, spec section 7). A pack that has this block resolves a
 * call through the declared type of its receiver; a pack without it resolves by names alone (level 1). Every entry names
 * node kinds and grammar fields: no entry is a function.
 */
export interface TypingRules {
  /** How a type expression reads. */
  type: {
    /** Kinds of a plain type name. */
    names: readonly string[];
    /**
     * A type name qualified by an import: its kind and the fields of the qualifier and of the name. A language that has no
     * such form leaves it out. With `packages`, a qualifier that is the whole path of a package of the repo names that
     * package too (`a.b.T`), not only a name an import binds.
     */
    qualified?: { kind: string; qualifier: string; name: string; packages?: true };
    /**
     * The number of type parameters is part of the identity of a type: a name that a package declares with different
     * numbers (`Foo` and `Foo<T>`) is several types, which the index does not tell apart at a use site, so such a name is no
     * type (its methods are no target either). Parts of one type merge only when their numbers are equal.
     */
    byParameterCount?: true;
    /** Names of types the language provides that have no declaration in the repo: each is a type of its own that nothing else declares, so an extension method of it can be found. */
    builtin?: readonly string[];
    /** Kinds that wrap a type and hold it as their first named child (pointer, parentheses). */
    wrappers: readonly string[];
    /** Kinds that wrap a type and hold it in a field, when the first named child is not it (a reference with a lifetime, an object type). */
    fielded?: readonly { kind: string; field: string }[];
    /**
     * The name that stands for the type of the declaration whose body the code is in (`Self`). Inside a type body or a
     * block of members it reads as that type; anywhere else it is no type.
     */
    self?: string;
    /**
     * A generic instantiation: its kind and the field holding the generic type (the first named child when there is no
     * field), and the kind of its child that holds the type arguments (each a type; one that is not read is unknown). A
     * language without it reads types without their arguments.
     */
    generic: { kind: string; field?: string; arguments?: string };
    /**
     * The type parameters of a declaration (the field named by `generics`): the kind of each entry and the kinds of its
     * child that is the parameter's name; `bare` are the kinds of the entries that are themselves a name (a parameter
     * without bounds). With `bounds`, a parameter that has exactly one bound reads, in the parameters and locals of the
     * declaration, as the type of that bound: the entry's field of the name, its field of the bounds, the kinds in a list
     * of bounds that are no type (`ignore`), and the clause that lists bounds apart from the parameters, with its
     * predicates and their fields of the bounded name and of the bounds. A parameter with several bounds is not read.
     */
    parameters?: {
      entry: string;
      names: readonly string[];
      bare?: readonly string[];
      bounds?: {
        name: string;
        field: string;
        ignore: readonly string[];
        where?: { kind: string; predicate: string; name: string; bounds: string };
      };
    };
    /**
     * Types outside the repo whose accessors return one of their type arguments: the package, the simple names of
     * the types, and for each method name the index of the type argument it returns. A type is known by its package (an
     * import or a package imported whole), so a type of the repo or of another library with the same name is not one.
     */
    library?: readonly {
      package: string;
      types: readonly string[];
      returns: Readonly<Record<string, number>>;
    }[];
    /** Kinds that hold a run of values of one type, and the field holding that type. */
    sequences: readonly { kind: string; element: string }[];
    /** A map type: its kind and the fields of the key and of the value. */
    maps?: { kind: string; key: string; value: string };
    /** Names of types the language provides itself: a type of the repo only where a package declares the name. */
    predeclared: readonly string[];
    /** Kinds of type expressions that hold other types but are not read as one (a qualified name the pack has no rule for). */
    unread: readonly string[];
    /**
     * Annotations that allow the absence of a value and read as the type of the value: a generic written with one
     * argument (`Optional[A]`), and a binary expression one side of which is the absent value (`A | None`, `None | A`).
     * A binary expression with no such side (a union of two types) is not read.
     */
    nullable?: {
      /** Names (the last segment of a qualified name) of the generics that read as their one argument. */
      generics: readonly string[];
      /**
       * The kinds a generic is written as: the field holding its name (empty: its first named child) and where its
       * arguments are, the kind of the child that holds them or the field that does.
       */
      forms: readonly { kind: string; head: string; arguments: { kind?: string; field?: string } }[];
      /** The binary expression: its kind, the field of its operator, the operators that make a union, the fields of its two sides and the kinds of the absent value. */
      union: {
        kind: string;
        operator: string;
        operators: readonly string[];
        sides: readonly [string, string];
        none: readonly string[];
      };
    };
    /**
     * A type written as a string (a forward reference): the kind of the string, of the child that holds its text, and
     * the pattern a text must match to be read as a plain or qualified name (the parts are joined by the import separator).
     */
    quoted?: { kind: string; content: string; name: RegExp };
  };
  /**
   * The declarations that name the package of a file (a language without one leaves `clause` out; `name` is the field that
   * holds the name, else it is the last named child), how the package is identified (`directory`: the workspace name and
   * the folder below it; `clause`: the name the declaration gives, whatever the folder; `file`: each file is a package of
   * its own, named by its path below the workspace, and an import names it with the path alone, found in the workspace of
   * the importing file or in one it depends on), and the ending of a name that makes a package of its own that no import
   * reaches. A file with more than one such declaration (or one inside another) has no package of its own. With
   * `nested`, the types of a package are in scope in the packages whose names start with its name (`a.b` is in scope in
   * `a.b.c`). With `file`, `roots` are the folders below a workspace that hold its packages instead of the workspace
   * folder itself, and `index` the name (without extension) of the file that stands for its folder. With `reexports`, a
   * name that a file imports from such an index file, which that file binds by an import of its own, is the one it is
   * bound to there, followed through at most that many index files. With `entries`, a file with one of these names
   * (without extension) directly in a root folder stands for the workspace itself, as an index file stands for its folder.
   * With `paths`, a module path (an import, a qualifier, the prefix of a called name) starts with one of three words:
   * `root` (the module at the root of the workspace of the file), `self` (the module of the file) or `parent` (the
   * module that holds it, once for each repetition); any other first segment is the name of a workspace (the file's own
   * or one it depends on, the rest being the path inside it) or of a module inside the module of the file.
   */
  package: {
    clause?: readonly string[];
    name?: string;
    nested?: true;
    path: "directory" | "clause" | "file";
    separate?: string;
    roots?: readonly string[];
    index?: string;
    entries?: readonly string[];
    reexports?: number;
    paths?: { root: string; self: string; parent: string };
  };
  /** Where decorators sit; with it, a function declared several times in a file, all but one marked as a stub, has the one declaration that is not. */
  decorators?: DecoratorRules;
  /** What a call of a type of the repo runs; without it a type that is called makes no edge. */
  construction?: ConstructionRules;
  /**
   * Extension methods: a method whose first parameter (kind `parameter`) has a child with the text `marker` is a function
   * of the type that parameter has (`type` is its field), called as a method of any value of that type. A call
   * `x.m()` that no method of the type of `x` answers goes to one in a package the file sees (its own, the ones it is
   * nested in, the ones it imports whole) whose first parameter has the type of `x` or a supertype of it in the repo.
   * No extension is read for a type of the repo that has a supertype outside it.
   */
  extensions?: { parameter: string; marker: string; type: string };
  /** The call that stands for the one base of the enclosing type (`super()`); a method called on it is looked up in that base. */
  parent?: ParentRules;
  /** The kind of the child of a function declaration that makes its result a deferred value: the result is not read as the declared type. */
  deferred?: string;
  /**
   * What only the flow resolver (level 3) reads: values that flow into names without a declared type. A pack that has it
   * is not resolved by declared types alone where a name has no type of its own.
   */
  flow?: FlowRules;
  /** Aliases of an import that bind no name. */
  unboundAliases: readonly string[];
  /** The shape of a list of result types: the list kind, and in each entry the field of the names, the kinds that are names and the field of the type. A language with one result type leaves it out. */
  results?: { list: string; name: string; nameKinds: readonly string[]; type: string };
  /**
   * The members of a class type: the node that holds them (for a type with a body, its entries are read from the body),
   * its entries, and in each entry the field of the names, the kinds that are names and the field of the type. An entry
   * without a name is an embedded (extended) type. With `declarator`, a name that has that field is a declarator and the
   * name is the field of it. With `holder`, an entry that has a child of that kind declares its names in it (`int a, b;`
   * holds one type and one declarator per name): the type is read from the child and the names are its children of the
   * kinds `nameKinds`. `callable` says that a member holding a function may be called by its name.
   */
  members: {
    container: string;
    entries: readonly string[];
    name: string;
    nameKinds: readonly string[];
    type: string;
    declarator?: string;
    holder?: string;
    callable: boolean;
  };
  /** The elements of an interface body that name another interface, and the kinds of such a name. Any other element makes the method set open. */
  interfaces: { embeds: readonly string[]; embedKinds: readonly string[] };
  /**
   * Supertypes written in the declaration of a type: each entry names the field (or, when the grammar has none, the kind
   * of the child) that holds them and the edge they make (`extends` for a class or interface, `implements` for an
   * interface a class declares). `keywords` are the kinds of the entries of that list that are options of the declaration
   * and no supertype (`metaclass=M`): a type that has one is created in a way its declaration does not tell. The edge
   * `inferred` is for one list that holds both: `implements` from a class to an interface, `extends` for any other pair.
   */
  supertypes: readonly {
    field?: string;
    kind?: string;
    edge: "extends" | "implements" | "inferred";
    keywords?: readonly string[];
  }[];
  /** How a type comes to implement an interface: `structural` when its method names cover the interface's, `nominal` when it declares it. */
  implements: "structural" | "nominal";
  /**
   * A language whose code sits in type bodies: a bare name or call inside a body names a member of the enclosing type,
   * of a type it extends, or of a type around it; a local never hides a method (unless `callableLocals`: a local may be
   * called, a function or a delegate, and then a call of its name is no call of a method); a name that is a type reaches
   * its static members. `self` and `parent` are the kinds of the expressions that stand for the enclosing type and for
   * its superclass.
   */
  enclosing?: { self: readonly string[]; parent: readonly string[]; callableLocals?: true };
  /**
   * The kinds of the expression that stands for the value a method is called on, in a language whose bare names are no
   * members (`enclosing` makes them so, and then names its own `self`): the value has the type of the declaration the
   * method belongs to.
   */
  self?: readonly string[];
  /**
   * Overloads: methods of one name are told apart by the number of their parameters. `arguments` is the field of a call
   * site that holds the arguments, `parameters` the kinds of the entries of a parameter list and `variadic` those among
   * them that take any number of arguments. `rest` is the field of the parameter list that holds parameters written
   * without a node of their own, which take any number of arguments; `optional` is the kind of the token that starts a
   * default value in a parameter, which then may be left out. `overloads` says what a call gets when the number of
   * arguments leaves several methods: an edge to each at `low` confidence, or none.
   */
  arity?: {
    arguments: string;
    parameters: readonly string[];
    variadic: readonly string[];
    rest?: string;
    optional?: string;
    overloads: "low" | "none";
  };
  /**
   * An expression that creates a value by calling a constructor: its kind, the field of the type and of the arguments,
   * and the kind of its child that holds a body of members, which makes the value an instance of a subtype of the type.
   */
  construct?: { kind: string; type: string; arguments: string; body?: string };
  /** Field of a type declaration that holds its type parameters, or, when the grammar has none, the kind of the child that does. */
  generics: string;
  /** Package-level variables: declarations, specs, and the fields of a spec that hold its type and its values. */
  vars: { declarations: readonly string[]; specs: readonly string[]; type: string; value: string };
  /** Names of functions that are never called by name. */
  unnamed: readonly string[];
  /** What is called at a call site (the level 1 `callee` lists only the forms that need no type). */
  callee: {
    /** Kinds of a bare name. */
    names: readonly string[];
    /** A name reached through an operand: kind, and the fields of the operand and of the name. */
    members: readonly { kind: string; operand: string; name: string }[];
    /** Kinds an operand has when it is a plain name. */
    operands: readonly string[];
    /**
     * A name reached through a path of names (`a::b::f`): the kind of the path, the fields of its prefix (itself a path of
     * the same kind, or one name) and of its last name, and the kinds of a segment (a plain name, or one of the words
     * `typing.package.paths` lists). The prefix names a module of the repo, a type of the repo, or the type `typing.type.self`
     * stands for; the name is a function of the module or a method of the type. Any other prefix gives no edge.
     */
    paths?: readonly { kind: string; path: string; name: string; segments: readonly string[] }[];
    /** True when the name before the operand of a member is always a value: an import that binds a module, and a type of that name, are not read there. */
    operandsAreValues?: true;
  };
  /** A conversion written as a call: its kind and the field of the type it names. One whose type is a generic instantiation counts as a call site. */
  conversion?: { kind: string; type: string };
  /** Functions the language provides that have a result type the call site gives: the field of the arguments, the names whose result has the type named by the first argument, and the names whose result has the type of the first argument. */
  builtins?: {
    arguments: string;
    typed: readonly string[];
    first: readonly string[];
  };
  /** How an expression reads. */
  expressions: {
    /** Kinds that wrap an expression and hold it as their first named child. */
    wrappers: readonly string[];
    /** Kinds of a plain name. */
    names: readonly string[];
    /** An element of a value that has the type of the element: its kind and the field of the value. */
    index: { kind: string; operand: string };
    /** Expressions that have the type of their operand, optionally only for some operators. */
    through: readonly {
      kind: string;
      operand: string;
      operator?: { field: string; values: readonly string[] };
    }[];
    /** Expressions that have the type they name. */
    typed: readonly { kind: string; type: string }[];
  };
  /** Where a name declared inside a function gets its type. `from` is where the name becomes visible: the `start` or the `end` of the declaration. */
  locals: {
    nameKinds: readonly string[];
    /**
     * Kinds that hold a list of names (`a, b = ...`). Without this, any node in a field of names holds names among its
     * children; with it, only these do. An empty field name in the entries below says the names are the children of the
     * node itself, of the kinds in `nameKinds`.
     */
    nameLists?: readonly string[];
    /**
     * Kinds of the nodes that end the scope of a name: a declared name (a declaration, not a parameter) is seen from where
     * `from` says to the end of the nearest node around it of one of these kinds, and an outer name of the same spelling is
     * seen again after it. Without this a name is seen to the end of the function.
     */
    blocks?: readonly string[];
    /**
     * Declarations inside a function of names the module has too: the kinds (and the field of the name) of items declared
     * in a body, and, with `imports`, the names that an import declared in a body brings (`import.trees`, read in the node
     * that holds the declaration). Such a name hides, in the whole function, the type, the function and the module of that
     * name that a file level declaration or import binds: it is looked up nowhere.
     */
    items?: { kinds: readonly { kind: string; name: string }[]; imports?: true };
    /** Parameters: the field of the names and of the type; a `variadic` one holds a sequence of its type. */
    parameters: readonly {
      kind: string;
      name: string;
      type: string;
      variadic: boolean;
      from: "start" | "end";
    }[];
    /**
     * Declarations of names with values and an optional type: the field of the names, of the type (if the declaration has
     * one; `parentType` is the field of the parent node that holds it, for a declarator that shares one type) and of the
     * values. Without `values`, the value is the last named child of the declaration that is not a name.
     */
    declarations: readonly {
      kind: string;
      names: string;
      type?: string;
      parentType?: string;
      values?: string;
      from: "start" | "end";
    }[];
    /** Type names that say the type is the one of the value (`var x = ...`). */
    inferred: readonly string[];
    /** Kinds of the node that holds the several values of a declaration; any other node in the values field is one value. */
    valueLists: readonly string[];
    /** Names that take the elements of a value: the field of the names and of the value ranged over. */
    ranges: readonly { kind: string; names: string; source: string; from: "start" | "end" }[];
    /**
     * Names whose type is not read. They still hide a name of an outer scope. With `scope`, a name that starts being
     * visible `from` the `start` is visible from the start of the nearest node around it of one of those kinds (the
     * variable of a comprehension is the name in the expression that comes before it).
     */
    untyped: readonly { kind: string; names: string; from: "start" | "end"; scope?: readonly string[] }[];
  };
  /** Kinds of the expressions a place in a file can name (`targetAt`, `typeNameAt`). */
  lookups: readonly string[];
}

export interface LanguagePack {
  id: string;
  /** Name shown to people. */
  label: string;
  /** Extensions of source files, with the dot. */
  extensions: readonly string[];
  /** Globs (on repo-relative paths, dot files included) of paths that are never indexed. */
  skipPaths: readonly string[];
  /** Globs of test files. */
  testPatterns: readonly string[];
  /** Patterns a generated file's text matches; such a file carries the `generated` directive. */
  generatedPatterns: readonly RegExp[];
  /** Globs (on repo-relative paths) of generated files; such a file carries the `generated` directive too. */
  generatedPaths: readonly string[];
  /** The tree-sitter grammar: the `@ast-grep` language package and the name it is registered under. */
  grammar: { package: string; name: string };
  nodes: {
    /** Kind of a node the parser marks as a syntax error. */
    errorKind: string;
    /**
     * Item macros: a call at the top of a file or of a module written in place (`name! { ... }`, `name!( ... );`) whose
     * body parses on its own, with no syntax error, as declarations (`items`, at least one of them in `defining`) is read
     * as those declarations where they are written (`pin_project! { pub struct S { ... } }` declares `S`). The parser
     * gets the file with the call's name, its delimiters and a closing `;` turned into spaces, so lines and offsets stay.
     */
    macroItems?: {
      invocation: string;
      /** A statement that holds only a call (`name!( ... );` at the top of a file). */
      statement: string;
      /** The child of the call that holds its body, delimiters included. */
      body: string;
      /** A module written in place, whose body is searched too. */
      module: { kind: string; body: string };
      items: readonly string[];
      defining: readonly string[];
    };
    function: readonly DeclarationRule[];
    method: readonly DeclarationRule[];
    /** The receiver of a method: its parameter node, the field holding the type, and how the base type is found. A language whose methods sit in type bodies leaves it out. */
    receiver?: { parameter: string; type: string; baseType: BaseTypeRule };
    /** Type declarations: `class` and `interface` are kinds of the type node, any other type is `type`. */
    types: {
      declarations: readonly string[];
      specs: readonly string[];
      /** Kinds that group specs inside a declaration. */
      groups: readonly string[];
      /** Specs that are always `type` (aliases). */
      aliases: readonly string[];
      name: string;
      type: string;
      class: readonly string[];
      interface: readonly string[];
      /** Methods declared in the body of an interface type are symbols named `<interface>.<method>`. */
      interfaceMethods?: {
        container: string;
        members: readonly string[];
        rule: Omit<DeclarationRule, "kind">;
      };
      /**
       * Declarations that are types with a body of members. Their symbols are named by the chain of types around them
       * (`Outer.Inner`), and the methods in their bodies `<type>.<method>`.
       */
      bodied: readonly BodiedTypeRule[];
      /**
       * A bodied declaration that has a child of kind `node` with the text `keyword` is one part of a type: the parts of
       * one name in one package, all marked so, are one type (their members, fields and supertypes together).
       */
      partial?: { node: string; keyword: string };
      /** Kinds of body nodes that hold members, or hold nodes that do (they are walked through). */
      bodies: readonly string[];
      /**
       * An expression that creates a value of a type with a body of members of its own, outside any declaration of a type:
       * its kind, the field of the type it names, the kind of its child that holds the body, and the prefix of the name the
       * body gets (`<enclosing type>.<member>.<prefix><n>`: the member of the type that holds the expression, and `n`
       * counting from 1 in source order within that member). The members of such a body are symbols, named by that name.
       */
      anonymous?: { kind: string; type: string; body: string; prefix: string };
      /** An element of an enumeration's body that may carry a body of members: its kind and the fields of its name and its body. The body is named `<enclosing type>.<name>`. */
      constants?: { kind: string; name: string; body: string };
      /**
       * A block of members of a type that is declared elsewhere, optionally in the name of an interface it implements: its
       * kind, the fields of the type, of the interface and of the body, how the name of the type is found in the type
       * expression, and the field of the block's own type parameters. Its members are symbols named `<type>.<member>`, as
       * those of a type body are; a block whose type is one of its own type parameters, or is not read, names the type
       * `baseType.unknown`. The type has the interface among its supertypes (an `implements` edge) wherever the block is.
       * With `nested`, the blocks in a module written in place (`import.submodules` says its kind and its body field) add
       * their methods to the type of that name, as methods with no symbol: the methods the type has are then not told by
       * the blocks outside such a module alone. The type is the last name of a qualified one, and any type with that name
       * in the file's package may be meant.
       */
      impls?: {
        kind: string;
        type: string;
        interface: string;
        body: string;
        baseType: BaseTypeRule;
        generics: string;
        nested?: true;
      };
      /**
       * A module written in place (`mod a { ... }`): its kind and the fields of its name and its body. The declarations in
       * the body are symbols like those at the top of the file, named `<module>.<name>` (`tests.word`, `tests.Fixture.new`),
       * one `<module>.` per level of nesting. Only the symbols of a file read them; the resolver does not.
       */
      modules?: { kind: string; name: string; body: string };
    };
    /** Constants and variables: every name is a `const` symbol. */
    values: {
      declarations: readonly string[];
      specs: readonly string[];
      groups: readonly string[];
      /** Field holding the names (it may repeat) and the kinds that are names. */
      name: string;
      nameKinds: readonly string[];
    };
    import: {
      declarations: readonly string[];
      specs: readonly string[];
      groups: readonly string[];
      /** Field holding the imported path, or the kinds of the child that holds it when the grammar has no field. */
      path?: string;
      pathKinds?: readonly string[];
      /** Field holding the optional local alias. */
      alias?: string;
      /** Quote characters around the path. */
      quotes: string;
      /** Separates the segments of an imported path. The first segments are a workspace name, the rest a folder in it. */
      separator: string;
      /** The local name of an import without an alias: the last path segment, skipping a segment that matches `skip`. */
      localName: { skip: RegExp };
      /**
       * Imports that name what they bring in: the last segment of the path is a type (or, with `static`, a member of a
       * type) and the rest its package. `onDemand` is the kind of the child that stands for every name of the path,
       * `static` the kind of the child that makes the names members. `bare` says what an import without an alias and
       * without `onDemand` brings in: one `name` (the last segment), or every name of the path (`demand`). With an alias
       * the import brings in the last segment under it. Without `named` every import brings in a package.
       */
      named?: { onDemand?: string; static: string; bare: "name" | "demand" };
      /** Imports written as statements that list modules, or names taken from a module; they are read besides `declarations`. */
      modules?: ModuleImportRules;
      /**
       * Imports written as a tree of paths (`a::b::{c, d as e, f::*, self}`), read besides `declarations`: the kinds of the
       * statements and the field of each that holds the tree. A tree is a path (a name of the path is brought in), a path
       * with a list (`scoped`: the fields of the prefix and of the list), a list of trees alone (`list`), a tree under another
       * name (`aliased`: the fields of the tree's path and of the name), every name of a path (`onDemand`, written with the
       * path and a last `*`), or the word that stands for the prefix itself (`self`, as a kind). Each name gives one import
       * from the path of its prefix, the way `named` reads one.
       */
      trees?: {
        declarations: readonly string[];
        argument: string;
        scoped: { kind: string; path: string; list: string };
        list: string;
        aliased: { kind: string; path: string; alias: string };
        onDemand: string;
        self: string;
      };
      /**
       * A declaration of a module that has a file of its own: its kind, the fields of its name and of its body (a module with
       * a body is written in place and is no import) and the word that names the module around it. It imports the module of
       * that name from the module around it.
       */
      submodules?: { kind: string; name: string; body: string; parent: string };
    };
    /** Kinds of a call site. */
    call: readonly string[];
    /** What is called at a call site, read by the name resolver. */
    callee: {
      /** Field of a call site that holds the called expression; null when the call site itself holds the operand and the name (a member node without an operand is a bare name). */
      field: string | null;
      /** Kinds of a bare name (`run`). */
      names: readonly string[];
      /** A name reached through an operand (`<operand>.<name>`): its kind, the fields of both parts, and the kinds an operand that is a plain name has. */
      member: { kind: string; operand: string; name: string; operands: readonly string[] };
    };
    /** Where the types sit; a pack that has it resolves calls at level 2. */
    typing?: TypingRules;
    /** Rule for `exported`. */
    exported: ExportedRule;
    signature: { empty: string; maxLength: number };
    measure: {
      /** Kinds that add one to the complexity. */
      branches: readonly string[];
      /** A binary node whose operator is one of `operators` adds one. */
      binary: { kind: string; operator: string; operators: readonly string[] };
      /** Kinds that count as one statement. */
      statements: readonly string[];
    };
  };
  workspace: {
    /** The manifests that mark a workspace. A directory with files of several rules is a workspace of the first rule. */
    manifests: readonly ManifestRule[];
    /** Directory names a manifest search never enters (dot folders are never entered). */
    skipDirs: readonly string[];
    /** A workspace is an `app` when a source file that is not a test matches `main`, a `package` otherwise. */
    main: RegExp;
    /** Manifest of the repo that lists the workspaces that belong together, and its directive; without one every workspace of the language in the repo belongs together. */
    group?: { file: string; directive: string; tokens: number };
    /** Names that are the same workspace: two names are equal when they are after lower-casing (`lower`) and replacing each match of `fold` by `as`. Without it names are compared as written. */
    sameName?: { fold: RegExp; as: string; lower: boolean };
  };
  tokens: {
    /** Kinds that are identifiers; only `local` ones are renamed. */
    identifiers: readonly string[];
    local: string;
    strings: readonly string[];
    numbers: readonly string[];
    comments: readonly string[];
    /** Anonymous tokens left out of the exact stream. */
    punctuation: readonly string[];
    /** The field holding the name a declaration introduces (its own name). */
    ownName: string;
    /** Names declared inside a declaration, found from these nodes. */
    locals: {
      parameters: { kinds: readonly string[]; field: string };
      /** Nodes that bind the names in `field`; an empty `field` says the names are the children of the node that are of the `local` kind. */
      bindings: readonly { kind: string; field: string }[];
      /** Specs whose names are local unless the spec is the declaration itself. */
      specs: { kinds: readonly string[]; field: string };
      /** A name that is never renamed. */
      blank: string;
    };
    embedding: {
      /** String kinds reduced to `stringText`. */
      strings: readonly string[];
      stringText: string;
      /** Prefix of the renamed names: `v1, v2…`. */
      localPrefix: string;
    };
  };
  kindLabels: Readonly<Record<SymbolKind, string>>;
  factSheetHints: readonly string[];
  thresholds: DupThresholds;
}
