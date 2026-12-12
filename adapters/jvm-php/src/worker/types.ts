/**
 * Shapes shared by the worker core and the three language supports.
 *
 * A language support turns one parsed file into an `OutlineFile` (phase A, needs the parser). The
 * language-neutral resolvers in `common/` then turn all outlines of a request into graph facts
 * (phase B, pure JavaScript). The outline therefore carries everything a resolver needs and nothing
 * that points back into the parse tree.
 *
 * Conventions for every field below:
 * - Lines are 1-based and inclusive.
 * - A qualified name is the name the node gets in the graph: types use `<namespace><separator><Outer.Inner>`
 *   and members append `.<name>`. Declarations with the same qualified name in the same file merge.
 * - Names that were written in the source ("as written") are passed on without resolution; the
 *   resolvers bind them through the imports and the namespace of the file.
 */

/** The three languages this worker can host. */
export type TreeSitterLanguage = "java" | "kotlin" | "php";

/** One source file of a request. */
export interface SourceFile {
  /** Workspace-relative POSIX path. */
  readonly path: string;
  /** Full source text (valid Unicode). */
  readonly content: string;
  /** SHA-256 (64 hex digits) of the UTF-8 content. */
  readonly hash: string;
}

/** A 1-based, inclusive line range. */
export interface SourceSpan {
  readonly startLine: number;
  readonly endLine: number;
}

/** Graph kind of a declared symbol. A `Test` is a symbol that a `TestDecl` turned into a test. */
export type SymbolKind = "Class" | "Interface" | "Function" | "Method";

/**
 * The access of a declaration when it is not public: `private` (Java: the top-level class body; Kotlin:
 * the class, or the file for a top-level declaration; PHP: the declaring class), `package` (Java: no
 * modifier on a member of a class), `protected`, `internal` (Kotlin: the module). Absent means public.
 */
export type AccessLevel = "private" | "package" | "protected" | "internal";

/** A member that the language gives a type without a declaration (see `SymbolDecl.implicitMembers`). */
export interface ImplicitMember {
  readonly name: string;
  /** The number of parameters; `-1` when any number is accepted or it is not known. */
  readonly arity: number;
  /** True for a static member: an on-demand static import brings it in, an instance member it does not. */
  readonly isStatic?: true;
  /** True when a declaration of the same name and arity written in the type takes the place of the member (a record accessor, the `copy` of a data class). */
  readonly replaceable?: true;
  /** The parameter types, when a declaration with the same ones overrides the member. */
  readonly parameters?: readonly string[];
  /**
   * True for a member that the language generates in the type itself (the `equals`, `hashCode` and `toString` of a Kotlin data class and data object; Kotlin specification,
   * Declarations, Data class declaration). The generated function overrides an open or abstract function of a supertype that has the same signature, so a call finds the generated
   * member and not the supertype's declaration. It is not generated when the body of the type declares it (`replaceable`: only the data class and the `toString` of a data object
   * allow that) or when a supertype provides a `final` one with the same signature.
   */
  readonly generated?: true;
}

/** A type variable of a Java declaration: its name and the leftmost bound as written, without type arguments (`""` when it has none; the erasure is then `Object`). */
export interface TypeVariableDecl {
  readonly name: string;
  readonly bound: string;
}

/** One value inside an annotation argument. */
export type AnnotationItem =
  /** A string literal without escapes or interpolation. */
  | { readonly kind: "string"; readonly value: string }
  /** A name or qualified name (`GET`, `RequestMethod.GET`, `false`). */
  | { readonly kind: "name"; readonly value: string }
  /** A class literal (`Foo.class`, `Foo::class`): the type name as written. */
  | { readonly kind: "class"; readonly value: string }
  /** Anything else: a constant, a concatenation, a call. */
  | { readonly kind: "dynamic" };

/** An annotation with the arguments a route or a test needs. */
export interface RouteAnnotation {
  /** The name as written (`GetMapping` or `org.springframework.web.bind.annotation.GetMapping`). */
  readonly name: string;
  /** Argument values by name; the single unnamed argument is stored under `value`. An array gives several items. */
  readonly arguments: Readonly<Record<string, readonly AnnotationItem[]>>;
  readonly line: number;
  readonly endLine: number;
}

/** A declaration that becomes a graph node (Class, Interface, Function or Method). */
export interface SymbolDecl {
  /** Graph kind. Traits and enums are mapped by the language support (see the parity table). */
  readonly kind: SymbolKind;
  /** Graph qualified name, for example `com.shop.Order.total` or `App\Http\OrderController.show`. */
  readonly qualifiedName: string;
  /** Simple name (the last segment, without owner or namespace). */
  readonly name: string;
  /** Qualified name of the enclosing type; absent when the File contains the symbol directly. */
  readonly parent?: string;
  /** Declaration lines (modifiers and annotations included at the language's choice). */
  readonly span: SourceSpan;
  /** Largest accepted argument count (parameter count); absent when it is not known. */
  readonly arity?: number;
  /** Smallest accepted argument count (parameters without a default); defaults to `arity`. */
  readonly minArity?: number;
  /** True when the last parameter takes any number of arguments (varargs, `...$rest`). */
  readonly variadic?: boolean;
  /** True for constructors; `new Type(...)` resolves to one of them. */
  readonly isConstructor?: boolean;
  /** Cyclomatic complexity (`1 + decision points`); absent for symbols without a body. */
  readonly cyclomatic?: number;
  /** Overrides the namespace of the file for scope resolution (bracketed PHP namespaces). */
  readonly namespace?: string;
  /** True for the companion object of a Kotlin class: its members are reachable from the class without a receiver. */
  readonly companion?: true;
  /** The access of the declaration (see `AccessLevel`); absent means public. */
  readonly access?: AccessLevel;
  /** True for a Java method declared `static` (a static method of an interface is not inherited) and for a PHP `static` method (which has no `$this`). */
  readonly isStatic?: true;
  /** True for a `final` class/record/enum or `final` method (Java, Kotlin, PHP); a Kotlin data class does not generate a member that a supertype provides as final. */
  readonly isFinal?: true;
  /** Kotlin: true for an `open` class or an overridable (`open`, `abstract`, or non-`final` `override`) member function. */
  readonly isOpen?: true;
  /**
   * PHP only: true for an abstract class, and for a method that has no body (an abstract method, a method of an interface). The method
   * cannot be called with `::` (Zend `zend_std_get_static_method` throws `Cannot call abstract method`), and the class cannot be instantiated
   * (Zend `object_init_ex` throws `Cannot instantiate abstract class`).
   */
  readonly isAbstract?: true;
  /** PHP only: true for an enum, which cannot be instantiated with `new` (Zend `object_init_ex`: `Cannot instantiate enum`). */
  readonly isEnum?: true;
  /** True on a type that has members the reader did not keep (more overloads of a name than the cap): a member of its graph may be one of them, so the graph is open at this type. */
  readonly membersCut?: true;
  /** True for a PHP trait. The methods of a trait run in the class scope of the class that uses it, so the scope of code in a trait is not the trait itself (manual, Traits). */
  readonly trait?: true;
  /** True for a Kotlin `inner` class: its instances hold an instance of the outer class, which is an implicit receiver in its body. */
  readonly inner?: true;
  /** True for a Kotlin value class (`value class`, or the older `inline class`): a function that takes one has a JVM name with a hash suffix, and its own members are static methods. */
  readonly valueClass?: true;
  /** True for a Kotlin `object` or companion object declaration: the single instance is available wherever the object is nested. */
  readonly singleton?: true;
  /** True for a Kotlin class declared inside a function or lambda body: it captures the enclosing instance, which stays an implicit receiver in its body (Kotlin spec, Overload resolution, Receivers). */
  readonly local?: true;
  /**
   * Set on a named type that is declared inside something between its body and the type that holds it, which may bind a name before
   * that type: an anonymous class body or an object expression (`anonymous`), a lambda that may have a receiver (`lambda`), or an
   * extension function or a declaration with a context receiver (`receiver`). The types it is nested in, the top-level functions
   * and everything below them are reached only past that scope, so what they supply is capped with its reason.
   */
  readonly outerScope?: "anonymous" | "lambda" | "receiver";
  /**
   * Java, on a type declared inside anonymous class bodies: the supertype of each anonymous class around it, outermost first, as written in its `new`
   * expression (`null` when it is not written: an enum constant body). The member types and fields those supertypes declare or inherit are in scope in
   * the whole body (JLS 6.3, 8.5), so they bind a name before a local type, a field or a type of the package that the type reads.
   */
  readonly anonymousSupers?: readonly (string | null)[];
  /**
   * Set on a local type (Java and Kotlin): the offsets in the file, from the start of its declaration to the end of the block that
   * holds it, in which its simple name is visible (JLS 6.3, Kotlin specification, Scopes and identifiers). Its qualified name
   * carries the function that declares it, so no lookup by name reaches it from outside that range.
   */
  readonly visible?: readonly [from: number, to: number];
  /**
   * The members the language gives the type without a declaration, so that they are members of it and bind before anything
   * farther: the `values`, `valueOf` and inherited `Enum` methods of an enum, the accessors of a record (JLS 8.9.3, 8.10.3), the
   * `values`, `valueOf`, `entries`, `name`, `ordinal` and `compareTo` of a Kotlin enum class, the `copy` and `componentN` of a
   * data class, the `cases`, `from` and `tryFrom` of a PHP enum. They are not graph nodes.
   */
  readonly implicitMembers?: readonly ImplicitMember[];
  /**
   * PHP only: the ordinal of the namespace block that holds the declaration, counted from 1 over the `namespace` declarations of its
   * file (braced or not); absent before the first one. The imports of a block bind only its own names: PHP resets the import tables
   * at every namespace declaration (manual, Namespaces, Using namespaces).
   */
  readonly block?: number;
  /**
   * The simple names of the library supertypes the language gives the type without a heritage clause (Kotlin: an enum class is a
   * `kotlin.Enum`, which is `Comparable` and `java.io.Serializable`; an annotation class is a `kotlin.Annotation`). An extension
   * whose written receiver is one of them applies to the type, and the extensions of the default imports bounded by
   * `Comparable` apply to it.
   */
  readonly libraryBases?: readonly string[];
  /**
   * The parameter types of a Java or Kotlin function or method as written, without type arguments (`?` for a type the outline cannot
   * read): two declarations of the same name and arity with equal parameters are an override or a redeclaration, never two overloads.
   */
  readonly parameters?: readonly string[];
  /**
   * The parameter names of a Kotlin function, in order. A call that names an argument is applicable only to a declaration that has a
   * parameter of that name (Kotlin specification, Overload resolution, Determining function applicability for a specific call), so two
   * declarations with the same parameter types and other names are not one signature for such a call.
   */
  readonly parameterNames?: readonly string[];
  /** The number of type parameters a Kotlin function declares: a call with explicit type arguments is applicable only to a function with that many (spec, Overload resolution). */
  readonly typeParameters?: number;
  /**
   * The type variables that a Java generic method, constructor or class declares, each with the leftmost bound as written (JLS 4.4, 4.6).
   * A parameter type that is the name of one of them (or of one of an enclosing class) stands for its erasure, unless a member type or a
   * local class of the same name is nearer (JLS 6.4.1); the declaring scope decides, not the spelling.
   */
  readonly typeVariables?: readonly TypeVariableDecl[];
  /**
   * Java: the type variables of the generic method or constructor whose body declares this local type; they are in scope in the whole body of the
   * type, between its own members and the types around it (JLS 6.3, 6.4.1).
   */
  readonly enclosingVariables?: readonly TypeVariableDecl[];
  /**
   * PHP: true for a function or a class declared where it exists only when the code around it runs (inside an `if`, a function body or any statement other than a
   * top-level declaration; manual, Functions, Conditional functions), for a class-like declared after a `return`, `throw` or `goto` of its file that may be taken
   * (manual, `return` and `include`), and for a class-like or function whose name a file of the request checks with `class_exists`, `interface_exists`,
   * `trait_exists`, `enum_exists` or `function_exists`. An internal, vendor or earlier declaration of the name may bind a call instead.
   */
  readonly conditional?: true;
  /** Java: true for a member type that is static, explicitly or because the language makes it so (an enum, a record, an interface, an annotation, a member of an interface; JLS 8.5.1, 8.9, 8.10, 9.5). */
  readonly staticMember?: true;
  /**
   * Java record: the canonical constructor the language declares when the record declares none (JLS 8.10.4): the component count and the component types as
   * written. It is a variable arity constructor when the last component is (`variadic`), and then it takes every number of arguments from one less than the count up.
   */
  readonly canonicalConstructor?: { readonly arity: number; readonly parameters: readonly string[]; readonly variadic?: true };
  /** The receiver type of a Kotlin extension function as written, without type arguments (a plain function has none). A member extension also has a parent. */
  readonly receiver?: string;
  /** True when the receiver of an extension is `Any` or a type parameter of the function: it applies to every type. */
  readonly receiverAny?: true;
  /** Kotlin: true for the declaration the index makes of an extension property (it is no node of the graph, and a value, not a function). */
  readonly extensionProperty?: true;
  /**
   * Java and Kotlin: the annotations of the declaration as the route and test logic reads them (the arguments only of the ones whose arguments matter); absent when it has none.
   * The list ends with the marker of an unread part when the reader did not read all of them (see `UNREAD_ANNOTATION`).
   */
  readonly annotations?: readonly RouteAnnotation[];
  /**
   * Java and Kotlin, on a method or function: the names, as written, of the annotations that stand on its parameters (without their arguments); absent when no parameter has one.
   * The list ends with the marker of an unread part (`UNREAD_ANNOTATION`) when the reader did not read all of them.
   */
  readonly parameterAnnotations?: readonly string[];
  /** Java and Kotlin: true for a class that cannot be instantiated by itself (`abstract`, a Kotlin `sealed` class): the framework never registers it, a subclass is registered instead. */
  readonly abstractType?: true;
  /** Java and Kotlin: true for an annotation type (`@interface`, `annotation class`). */
  readonly annotationType?: true;
  /** Java: true for a member class that is not static (it needs an enclosing instance, JLS 8.1.3). */
  readonly instanceMember?: true;
  /** Java and Kotlin: true for a method or function that has no body (abstract, or declared in an interface without a default). */
  readonly bodiless?: true;
  /** Java: true for a method declared `void`. Kotlin: true for a function with a block body and no declared type, or with the declared type `Unit`. */
  readonly voidReturn?: true;
  /** Kotlin: true for a function with an expression body and no declared type: its return type is the type of the expression, which the outline does not infer. */
  readonly inferredReturn?: true;
  /** Kotlin: true for a `suspend` function. On the JVM it takes a continuation and returns `Object`, whatever its declared type, so a framework that skips a test that returns a value does not run it. */
  readonly suspend?: true;
  /**
   * Kotlin, on a function: what the JVM method of it is when that is not the one the name says. `absent`: the function has no method a framework can scan (`@JvmSynthetic` makes it synthetic, an `inline` function with
   * a `reified` type parameter is not callable from Java); `renamed`: `@JvmName` gives the method another name than the function has.
   */
  readonly jvmMethod?: "absent" | "renamed";
  /**
   * Kotlin, on a function: true when it has the `override` modifier and writes no visibility (no `public`, `protected`, `internal` and no `private`). It then takes the visibility of the member it overrides,
   * up the hierarchy to the first declaration that writes one (Kotlin documentation, "Visibility modifiers", class members), so `access` stays absent here and does not say it is public.
   */
  readonly inheritsAccess?: true;
  /**
   * Kotlin, on a class: `other` when the class does not have exactly one public constructor without parameters (a constructor that takes parameters, with or without defaults, a `private` or `protected` one,
   * or more than one constructor). JUnit 4 and TestNG instantiate only a class of the other shape, so a test they may run is a guess for it.
   */
  readonly constructorShape?: "other";
  /**
   * Kotlin, on a class: true when it declares a `kotlin.test` `@Test` method that JUnit 4 rejects (not `public void` without parameters, or one whose return type is not read). JUnit 4 collects the `@Test`
   * methods of the superclasses as well and rejects the whole class on one error, so every class below this one is rejected too.
   */
  readonly junit4Rejects?: true;
  /** Java and Kotlin, on an annotation type: its elements with their defaults and their `@AliasFor`, so that a composed annotation can be read. */
  readonly annotationElements?: readonly AnnotationElement[];
  /** Java and Kotlin, on an annotation type: true when it has more elements than are kept, so a composed annotation that rests on it cannot be read. */
  readonly annotationElementsCut?: true;
  /**
   * PHP, on a method of a class or a trait: how sure the reader is that PHPUnit takes the method for a test, by what marks the method (its name, the `Test` attribute, `@test`), without the
   * rule about the file name (a file that holds the class decides that). A class that inherits the method from a parent or a trait has the test (`common/php-inherited.ts`).
   */
  readonly testMarker?: "verified" | "heuristic";
  /** PHP, on a method: its Symfony `Route` attributes, before the prefix and the verbs of a class are put on them. A class that inherits the method has the routes. */
  readonly routeTemplates?: readonly RouteTemplate[];
  /** PHP, on a method or a class: the attributes that are not `Route` itself and could be a class that extends it (read where the request is joined: `common/php-route-attributes.ts`). */
  readonly attributeUsages?: readonly AttributeUsage[];
  /** PHP, on a class: what the Symfony file loader makes of it (the prefix and verbs of its first `Route` attribute). */
  readonly routing?: ClassRouting;
  /**
   * PHP, on a class declared with `#[Attribute(...)]`: the flags of the attribute (`Attribute::TARGET_*` and `IS_REPEATABLE` added up; 63, all targets, without arguments), or `null` when they
   * were not read. Absent for a class that is not an attribute class (PHP does not inherit the attribute: a subclass of `Route` is an attribute only when it declares it).
   */
  readonly attributeFlags?: number | null;
  /** PHP, on a `__construct`: what it passes to `parent::__construct`, for a class that extends `Route` (see `AttributeUsage`). */
  readonly forward?: ConstructorForward;
}

/** What a path argument of a Symfony `Route` holds: one string, a map of locale to path, or nothing that is read. */
export type PathValue = { readonly kind: "text"; readonly text: string } | { readonly kind: "map"; readonly entries: ReadonlyArray<readonly [string, string]> } | null;

/** The verbs that an attribute lists, and whether they were read: an attribute that lists none restricts nothing. */
export interface VerbList {
  readonly verbs: readonly string[];
  readonly read: boolean;
}

/** One Symfony `Route` attribute of a method. */
export interface RouteTemplate {
  /** The path as written on the method; the attributes whose path is not read are not kept (the reader warns about them). */
  readonly path: Exclude<PathValue, null>;
  readonly verbs: VerbList;
  /** True when the attribute has an `env` argument. */
  readonly env: boolean;
  readonly classification: "verified" | "heuristic";
  /** True for `Annotation\Route`, which Symfony 8 no longer has. */
  readonly old: boolean;
  readonly line: number;
  readonly endLine: number;
}

/** What the Symfony file loader makes of a class: whether it loads it, and the prefix and the verbs of its first `Route` attribute (`null` when they were not read). */
export interface ClassRouting {
  /** True for the first class of its file when it is not abstract. */
  readonly loaded: boolean;
  readonly globals: { readonly prefix: PathValue; readonly verbs: VerbList; readonly env: boolean } | null;
}

/** An expression of an attribute argument or of a call to `parent::__construct`, as far as the reader follows it. */
export type ArgExpr =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "param"; readonly name: string }
  | { readonly kind: "concat"; readonly parts: readonly ArgExpr[] }
  | { readonly kind: "list"; readonly items: readonly ArgExpr[] }
  | { readonly kind: "unknown" };

/** One argument of an attribute or of a call: with its label (`methods: [...]`) or without. */
export interface WrittenArg {
  readonly label?: string;
  readonly value: ArgExpr;
}

/** An attribute that is not `Route` itself, as written on a method or a class. */
export interface AttributeUsage {
  /** The class name as written (resolved where the request is joined, with the `use` declarations before `at`). */
  readonly written: string;
  /** The offset of the attribute in its file. */
  readonly at: number;
  readonly args: readonly WrittenArg[];
  /** True when the arguments were not all read (more than the reader keeps, or an unpacked argument). */
  readonly cut: boolean;
  readonly line: number;
  readonly endLine: number;
}

/** What a constructor passes to the constructor of its parent class: the parameters, and the arguments of the `parent::__construct(...)` call (`null` when it has none or it was not read). */
export interface ConstructorForward {
  readonly params: readonly { readonly name: string; readonly byDefault?: ArgExpr; readonly variadic?: true }[];
  readonly call: readonly WrittenArg[] | null;
}

/** An element of an annotation type: its default value and the `@AliasFor` that ties it to an attribute of another annotation or of the same one. */
export interface AnnotationElement {
  /** The name of the element. */
  readonly name: string;
  /** The default value as written; absent when the element has none or it is not a value the reader keeps. An empty array default is an empty list. */
  readonly default?: readonly AnnotationItem[];
  /** The `@AliasFor` of the element, when it has one. */
  readonly alias?: {
    /** The annotation type the attribute belongs to, as written in `annotation = X.class` (absent: the annotation type itself, so the element is a mirror of another element of it). */
    readonly annotation?: string;
    /** The attribute of that annotation (absent: the element's own name). */
    readonly attribute?: string;
  };
}

/** A Kotlin property that a call `name(...)` may reach through `invoke`; it is not a graph node. */
export interface PropertyDecl {
  /** Qualified name of the declaring class, interface or object. */
  readonly owner: string;
  readonly name: string;
  readonly access?: AccessLevel;
}

/** A Java field, interface constant or enum constant: a variable that a simple name may stand for, and which then obscures a type of the same name (JLS 6.4.2). */
export interface FieldDecl {
  /** Qualified name of the declaring class, interface or enum. */
  readonly owner: string;
  readonly name: string;
  /** Absent for a public one (an interface constant included). */
  readonly access?: AccessLevel;
  readonly isStatic?: true;
}

/** A Kotlin extension property (`val C.name: () -> Unit`); a call `name()` on a `C` may reach it through `invoke`. */
export interface ExtensionPropertyDecl {
  readonly name: string;
  /** The receiver type as written, without type arguments. */
  readonly receiver: string;
  /** True when the receiver is `Any` (`kotlin.Any`, nullable or not) or a type parameter in scope: it applies to every type. */
  readonly receiverAny?: true;
  /** Namespace the declaration is written in (the receiver name is resolved relative to it). */
  readonly namespace: string;
  /** Qualified name of the type the property is declared in (a member extension); the receiver name is read in the scope of that type, where its nested types and type parameters are visible. Absent for a top-level one. */
  readonly owner?: string;
}

/** How an import was written. */
export type ImportForm =
  /** A single type, function or constant: `import a.b.C`, `use A\B\C`, `use function A\f`. */
  | "type"
  /** All names of a namespace or package: `import a.b.*`. `target` is the namespace without `*`. */
  | "wildcard"
  /** Java `import static a.b.C.m` and `import static a.b.C.*`; `target` is the type, `member` the name or `*`. */
  | "static"
  /** PHP `require` or `include` of a file; `target` is the literal path. */
  | "file";

/** One import statement (group imports are expanded into one entry per name). */
export interface ImportDecl {
  readonly form: ImportForm;
  /** Fully qualified name or path as written, without a leading separator and without the alias. */
  readonly target: string;
  /** Imported member for `static` imports (`*` for all); unused otherwise. */
  readonly member?: string;
  /** Local name given by `as`; absent when the last segment of `target` is the local name. */
  readonly alias?: string;
  /** True for a `file` import whose path is not a string literal. */
  readonly dynamic?: boolean;
  /** PHP only: true for a `file` import written as a bare relative string literal (resolved at runtime via `include_path`, calling script dir, and CWD). */
  readonly bareRelative?: true;
  /** PHP only: `function` for `use function`, `const` for `use const`; absent for a class, interface or trait. The three kinds are separate namespaces. */
  readonly importKind?: "function" | "const";
  /** PHP only: the ordinal of the namespace block that holds the statement (see `SymbolDecl.block`); absent in a file without a namespace declaration. */
  readonly block?: number;
  /** Source line of the statement. */
  readonly line: number;
  /** PHP only: the offset of the statement in the file. A `use` binds only the code written after it (manual, Namespaces, Name resolution rules). */
  readonly at?: number;
}

/** A `extends`, `implements` or trait-use clause. */
export interface HeritageDecl {
  /** Qualified name of the declaring class, interface or trait. */
  readonly owner: string;
  /**
   * `INHERITS` or `IMPLEMENTS` when the syntax decides. `AUTO` when only the target decides (Kotlin
   * bare supertype): an in-set interface is `IMPLEMENTS`, anything else is `INHERITS` and heuristic.
   */
  readonly edge: "INHERITS" | "IMPLEMENTS" | "AUTO";
  /** Supertype as written, generic arguments removed. */
  readonly target: string;
  /** True when the language support knows the clause is only a guess (Kotlin `: Foo by x`). */
  readonly heuristic?: boolean;
  /** True for a PHP `use Trait;` clause: the trait's members count as the declaring type's own, ahead of its parent's. */
  readonly trait?: true;
  /** True for a PHP `use Trait { ... }` clause with an adaptation block (`insteadof`, `as`); the rules inside it are not read. */
  readonly adapted?: true;
  readonly line: number;
  /** PHP only: the offset of the clause in the file; the names of the clause are bound with the imports written before it. */
  readonly at?: number;
}

/** What stands in front of the method name of a call. */
export type CallReceiver =
  /** `foo()`: no receiver. */
  | { readonly kind: "none" }
  /** `this.foo()`, `$this->foo()`, `self::foo()` (`earlyBound`), `static::foo()` (`lateBound`). */
  | { readonly kind: "self"; readonly earlyBound?: true; readonly lateBound?: true }
  /** `super.foo()`, `parent::foo()`. */
  | { readonly kind: "super" }
  /** Java `TypeName.super.foo()` (JLS 15.12.1): the method of the superclass of the class `TypeName`, or of the superinterface `TypeName`; never a static method of `TypeName`. */
  | { readonly kind: "qualifiedSuper"; readonly typeName: string }
  /** `TypeName.foo()` or `Type::foo()`: the receiver is a type name as written. */
  | { readonly kind: "type"; readonly typeName: string }
  /** A variable, field or parameter with an explicitly declared type, as written. */
  | { readonly kind: "typed"; readonly typeName: string }
  /** Anything else (untyped variable, call result, expression). */
  | { readonly kind: "unknown" };

/** One call expression inside a body. */
export interface CallSite {
  /** Qualified name of the Function, Method or Test whose body holds the call. */
  readonly caller: string;
  /** `call` for method and function calls, `construct` for `new T(...)`, `this(...)`, `super(...)`. */
  readonly form: "call" | "construct";
  /** Simple method or function name; for `construct` with a `none` receiver, the type as written. */
  readonly name: string;
  readonly receiver: CallReceiver;
  /** Number of arguments; `-1` when it cannot be counted (spread). */
  readonly arity: number;
  /** The callee as written (`repo.save`, `$this->log`); names unresolved targets and rationales. */
  readonly text: string;
  readonly line: number;
  readonly endLine: number;
  /**
   * Set by the language support when the call sits where the names of the enclosing type may be bound
   * by something the syntax does not show: `anonymous` inside an anonymous class body or an object
   * expression (the anonymous object and its supertypes come first), `lambda` inside a lambda that may
   * have a receiver, `closure` inside a PHP closure whose `$this` and class scope may be rebound
   * (`Closure::bind`, `bindTo`, `call`), `trait` inside a method of a PHP trait, whose class scope is the class that uses it, `receiver` inside a declaration with a receiver that is not read (a context receiver, a local extension function). The resolver never proves a call without a receiver or on `this` against the
   * enclosing named type there: `this` and `super` of an anonymous body are unresolved, and a member
   * match of the enclosing type is `heuristic`. A call on a named type or a typed receiver, and a construct, is capped in PHP in an anonymous class, a closure or a trait
   * when the member it reaches is private or protected (its access depends on the class scope).
   */
  readonly memberScope?: "anonymous" | "lambda" | "closure" | "trait" | "receiver";
  /**
   * Java, inside anonymous class bodies: the supertype of each anonymous class that holds the call, outermost first, as written in its `new`
   * expression (`null` when it is not written: an enum constant body). The member types they inherit may hide the type a name stands for.
   */
  readonly anonymousSupers?: readonly (string | null)[];
  /**
   * True when the call sits in a part of the file that the parser could not read, so the declaration that holds it may be missing or
   * misplaced. It is independent of `memberScope`: whatever the form of the call and whatever else caps it, the resolver proves nothing there.
   */
  readonly damaged?: true;
  /** Offset of the call in the file: which local types are visible at the call (Java and Kotlin), and which `use` statements precede it (PHP). */
  readonly at?: number;
  /** PHP: the constructed class is named by `self` or `static`, so the class scope of the code decides which class it is. */
  readonly relative?: true;
  /**
   * PHP: what `$this` is in the innermost function-like body that holds the call, when the declaration that holds it does not tell
   * (`none`: a static method or a `static` closure, which have no `$this` and cannot get one; `bindable`: a closure that is not static,
   * whose `$this` may be rebound; `anonymous`: an instance method of an anonymous class, whose `$this` is that object). Absent means the body of
   * the declaration itself.
   */
  readonly thisKind?: "none" | "bindable" | "anonymous";
  /** PHP: with `thisKind` `anonymous`, the supertypes the anonymous class names (`extends` and `implements`), as written. */
  readonly anonymousBases?: readonly string[];
  /**
   * Set by the Kotlin support when a local function, parameter or local variable of the call's name was
   * declared before the call in an enclosing scope: it binds first (Kotlin spec, Overload resolution,
   * Call without an explicit receiver, step 1), and local declarations are not graph nodes.
   */
  readonly local?: true;
  /**
   * Set by the Kotlin support on a call with an explicit receiver when a local extension function of the call's name was declared before
   * the call in an enclosing scope: after the members of the receiver it is the next candidate (Kotlin spec, Overload resolution, Call
   * with an explicit receiver), and local declarations are not graph nodes.
   */
  readonly localExtension?: true;
  /** Kotlin: the names of the named arguments of the call, when it has any (`f(a = 1)`); a call that names an argument is applicable only to a declaration with a parameter of that name. */
  readonly named?: readonly string[];
  /** Kotlin: the number of explicit type arguments of the call (`f<A, B>(x)`), when it has any. */
  readonly typeArguments?: number;
}

/** A symbol that is a test. */
export interface TestDecl {
  /** Qualified name. For `replaces` tests it equals the qualified name of the method it replaces. */
  readonly qualifiedName: string;
  /** Display name of the test. */
  readonly name: string;
  /** Qualified name of the node that CONTAINS the test; absent for the File. */
  readonly parent?: string;
  readonly span: SourceSpan;
  /** `junit5`, `junit4`, `testng`, `kotest`, `phpunit`, ... */
  readonly framework: string;
  /** `verified` when the framework evidence is proven, `heuristic` when it rests on a simple name. */
  readonly classification: "verified" | "heuristic";
  /** The first segment of the qualified annotation name that made the test `verified` (see `RouteDecl.qualifiedHeads`). */
  readonly qualifiedHead?: string;
  /** True when the test node replaces the Function or Method with the same qualified name. */
  readonly replaces: boolean;
  readonly cyclomatic?: number;
  /**
   * The test counts only when `owner` reaches one of `baseNames` through its supertypes. Supertypes are
   * followed through the request for at most 16 hops. The check also accepts an external supertype
   * whose resolved name equals one of `baseNames`.
   */
  readonly requiresBase?: { readonly owner: string; readonly baseNames: readonly string[] };
  /**
   * Set when the class that declares the test cannot run by itself: an abstract class or an interface. The framework runs such a test through a concrete subclass, so the test is accepted only when
   * the request declares one; a test of an interface stays `heuristic` (the framework reports it under the implementing class).
   */
  readonly abstractOwner?: "class" | "interface";
  /**
   * Set on a `heuristic` TestNG test that the framework may not run: it was guessed from a class-level annotation, or its `enabled` is not a literal. The CONTAINS edge of the test shows the doubt
   * too (see `testContainsDoubt`).
   */
  readonly mayNotRun?: true;
  /**
   * Kotlin: set when the JVM method of the test is not the one its source name says, so a framework registers the test under another name or does not run it as written: `module` (an `internal`
   * function: `name$module`, and the module name is not in the source), `renamed` (`@JvmName`), `hash` (a value class as a parameter or receiver: `name-hash`), `static` (`@JvmStatic`: a static
   * method), `owner` (a member of a value class: a static method), `extension` (an extension function: the framework registers it under its plain name, and this node is named with its receiver),
   * `possible` (a parameter of a type that the request cannot see: it may be a value class), `inherited` (an `override` that writes no visibility, whose overridden member is not in the request or is `protected`: the name is not known).
   * The test stays a test, as `heuristic`, and both of its edges show the doubt (`jvmNameDoubt`).
   */
  readonly jvmName?: "module" | "renamed" | "hash" | "static" | "owner" | "extension" | "possible" | "inherited";
}

/** The handler a route points to. */
export type RouteHandler =
  /** A symbol declared in the same file (annotation on the handler). */
  | { readonly kind: "symbol"; readonly qualifiedName: string; /** The file that declares it, when it is not the file of the route. */ readonly file?: string }
  /** `[Controller::class, 'method']`: a method of a type named as written in this file. */
  | { readonly kind: "member"; readonly typeName: string; readonly member: string };

/** One route registration. */
export interface RouteDecl {
  /** Upper-case HTTP verb (`GET`, `POST`, ..., or `ANY`). */
  readonly verb: string;
  /** Literal path; a leading `/` is added when missing. */
  readonly path: string;
  /** Absent for inline anonymous handlers (closures, lambdas): the endpoint is kept without ROUTES_TO. */
  readonly handler?: RouteHandler;
  /** `spring`, `jaxrs`, `laravel`, `symfony`, `ktor`, ... */
  readonly framework: string;
  /** `verified` only with import evidence of the framework; `heuristic` when it rests on a simple name. */
  readonly classification: "verified" | "heuristic";
  /**
   * The first segment of every qualified annotation name that made the route `verified` (`org` of `org.springframework...GetMapping`). The first identifier of a qualified name is a
   * type name when a type of that name is in scope (JLS 6.5.2, 6.4.2; Kotlin specification, Scopes and identifiers), which the outline of one file cannot always see: the route is
   * `heuristic` when a type of that name is in scope where the annotation is written (`common/qualified-heads.ts`).
   */
  readonly qualifiedHeads?: readonly string[];
  /** The fixed reason a `heuristic` route carries when a part of its registration was not read completely (the verbs of a `methods` list that is cut, past the scan window or not made of literals). */
  readonly doubt?: string;
  /** Kotlin Ktor: the name of the `Route` extension function that holds the registration; its path is relative to the place the function is called from (`RouteCall`). */
  readonly via?: string;
  /** Kotlin Ktor: visibility of the `Route` extension function (`via`), when not public. */
  readonly viaAccess?: AccessLevel;
  readonly line: number;
  readonly endLine: number;
}

/** A call written in a Ktor routing block (Kotlin): the call of a `Route` extension function takes the prefix of the block it is called in. */
export interface RouteCall {
  /** The name of the function called. */
  readonly name: string;
  /** The path of the block the call is in, relative to the root of the routing block or to the extension function that holds it. */
  readonly prefix: string;
  /** The name of the `Route` extension function that holds the call; absent in a `routing { }` block. */
  readonly via?: string;
  /** Visibility of the `Route` extension function (`via`), when not public. */
  readonly viaAccess?: AccessLevel;
  readonly classification: "verified" | "heuristic";
  readonly line: number;
}

/** A route of a PHP file in the form that a loader can place again under its own prefix and namespace. */
export interface RouteExtras {
  readonly route: RouteDecl;
  /** The class of a string handler as the route call wrote it (`'UserController@index'` after the controller of a group was put in front); absent for any other handler. */
  readonly uses?: string;
  /** The namespace the groups of the file give a string handler, and whether it was written absolute (a loader's namespace does not go in front of it). */
  readonly namespace?: string;
  readonly namespaceAbsolute: boolean;
  /** True when the route is registered under a domain: a later route of the same verb and path may be another route. */
  readonly domain: boolean;
}

/** Where a loaded PHP file is: relative to the project root (`base_path`), to the workspace (`__DIR__`), or a path written without a base (tried against both). */
export interface LoadTarget {
  readonly base: "root" | "workspace" | "literal";
  readonly path: string;
}

/** One place of a PHP file that loads a routes file, with what the code around it gives the routes of that file. */
export interface LoadSite {
  /** `undefined` when the path is an expression that is not read. */
  readonly target: LoadTarget | undefined;
  readonly line: number;
  /** True when the place runs on its own (`bootstrap/app.php`, a provider, the `routes()` closure): the loaded file then has this context alone. */
  readonly root: boolean;
  /** The prefix of the groups around the place and of the call itself, as `joinPath` gives it. */
  readonly prefix: string;
  readonly namespace?: string;
  readonly namespaceAbsolute: boolean;
  /** True when a controller or a namespace around the place was not read: a string handler of the loaded file cannot be placed. */
  readonly handlerUnknown: boolean;
  /** Why the load may not happen (a condition around it). */
  readonly doubt?: string;
  /** False when the facade or the router of the call was not proven, or the place is under a condition. */
  readonly verified: boolean;
}

/**
 * PHP: what a file says about the loading of routes files, for the optional `finish` step of the language support. A routes file does not know its own prefix; the file that loads it is
 * another file of the request, so the reader keeps the routes in the form that can be placed again and the loads it found, on the outline of the file itself (no state outlives the
 * outline, so no request sees what another one read). The step consumes the field and the outlines it returns do not carry it; the resolvers never read it.
 */
export interface RouteLoadFacts {
  readonly extras: readonly RouteExtras[];
  readonly loads: readonly LoadSite[];
  /** True when the file holds code that loads routes files. */
  readonly loader: boolean;
  /** True when a part of the file was not read (a read was cut, or the walk skipped a subtree): the analyzer keeps no route of it that rests on the loader. */
  readonly unreadable: boolean;
}

/** Everything the resolvers need to know about one parsed file. */
export interface OutlineFile {
  readonly path: string;
  readonly language: TreeSitterLanguage;
  /** SHA-256 (64 hex digits) of the UTF-8 content. */
  readonly hash: string;
  /** Package or namespace of the file; empty when there is none. */
  readonly namespace: string;
  readonly symbols: SymbolDecl[];
  readonly imports: ImportDecl[];
  readonly heritage: HeritageDecl[];
  readonly callSites: CallSite[];
  readonly tests: TestDecl[];
  readonly routes: RouteDecl[];
  /** Kotlin: the calls in Ktor routing blocks that may call a `Route` extension function. */
  readonly routeCalls?: readonly RouteCall[];
  /** PHP: the routes and the loads of routes files that the `finish` step of the support places (see `RouteLoadFacts`); only the PHP support fills it, and the step removes it. */
  readonly routeLoads?: RouteLoadFacts;
  /**
   * PHP: true when the test runner may not load a test class of this file: a file of a `tests` directory whose name does not end in `Test.php`, or a test class that may not be
   * declared (under a condition or after an early exit of the file). The tests that a class of the file inherits are then `heuristic`, as the ones it declares.
   */
  readonly outsideDefaultSuite?: true;
  /**
   * Simple names of top-level declarations that have no node of their own (Kotlin properties, constants
   * and type aliases). An import of one resolves to the file instead of being reported as missing.
   */
  readonly topLevelNames?: readonly string[];
  /** Kotlin: the names of the top-level properties that have no receiver (an extension property is bound by its receiver, not by the name alone). */
  readonly topLevelProperties?: readonly string[];
  /** Simple names of the top-level type aliases of the file (Kotlin): classifiers of its package that have no node of their own. */
  readonly typeAliases?: readonly string[];
  /** Kotlin: target type names of `typealias Name = Target` declarations (when RHS is a class/interface type), used to follow aliased supertypes. */
  readonly typeAliasTargets?: readonly { readonly name: string; readonly target: string; readonly owner?: string }[];
  /**
   * The type aliases that are declared inside a type or a body (Kotlin 2.2 nested type aliases): classifiers of that scope that have no node of their own. Each entry is
   * the qualified name of the type that declares the alias (empty for an alias declared in a body), a NUL character, and the simple name of the alias.
   */
  readonly nestedTypeAliases?: readonly string[];
  /** Properties of the types of the file that a call may reach through `invoke` (Kotlin). */
  readonly properties?: readonly PropertyDecl[];
  /** The fields of the types of the file (Java): a simple name that one of them declares is a variable, not a type. */
  readonly fields?: readonly FieldDecl[];
  /** Extension properties declared in the file (Kotlin): a call may reach one through `invoke` on its receiver. They are not graph nodes. */
  readonly extensionProperties?: readonly ExtensionPropertyDecl[];
  /** Distinct simple identifiers in type or expression positions (never comments or strings), sorted. */
  readonly referencedNames: string[];
  /**
   * True when a bound of the reader dropped data the file holds that a proof may rest on (more overloads of a name than the reader keeps, more parameters, a body
   * with more members, types nested deeper than a name can show). The file then counts as not fully analyzed: the request is incomplete (see `analyzeRequest`).
   */
  readonly cut?: true;
  /**
   * True when a part of the file is unknown to the reader: a scan of the children of a node ended before its end (a flood of comments), the walk skipped a subtree or a tail, or the
   * text holds a Java unicode escape that could change tokens (JLS 3.3). What the reader took for the declarations of the file may be misread or incomplete, so every call
   * of the file is capped with `UNREADABLE_REASON`, every type of the file is open (`membersCut`), and a call that has the name of one of its declarations is capped wherever it is
   * written (`unreadNames`). See `common/unreadable.ts`.
   */
  readonly unreadable?: true;
  /**
   * Simple names of declarations that were not read completely although the file parses: a bound of the reader cut their signature (more modifiers or parameters than are
   * read, a `vararg` past the children read). In an unreadable file, the names of all its declarations. A call of such a name may bind one of them whatever its signature was read as:
   * it is capped with `UNREADABLE_REASON`.
   */
  readonly unreadNames?: readonly string[];
  /**
   * Simple names of declarations whose header the parser could not read (an ERROR or MISSING node among the modifiers, type parameters, parameters or supertypes): their signature
   * is misread, not missing. A call of such a name may bind one of them: it is capped with the damaged reason, wherever it is written.
   */
  readonly damagedNames?: readonly string[];
  /**
   * True when an import, a `use` or the package declaration of the file could not be read: the name it declares may bind a name the file writes before a type of the
   * package or a type that an import on demand brings in, so a type of the request that such a name stands for is not proven.
   */
  readonly unreadableImport?: true;
  /** Language-level warnings, plain English, without the file path (the worker adds it). */
  readonly warnings: string[];
}

/** The part of a tree-sitter node a language support may use. `web-tree-sitter`'s `Node` satisfies it. */
export interface TreeNodeLike {
  readonly type: string;
  readonly text: string;
  readonly isNamed: boolean;
  readonly hasError: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startPosition: { readonly row: number; readonly column: number };
  readonly endPosition: { readonly row: number; readonly column: number };
  readonly childCount: number;
  readonly namedChildCount: number;
  child(index: number): TreeNodeLike | null;
  namedChild(index: number): TreeNodeLike | null;
  childForFieldName(fieldName: string): TreeNodeLike | null;
  /** The S-expression of the node. */
  toString(): string;
}

/** The part of a tree-sitter cursor the worker uses. `web-tree-sitter`'s `TreeCursor` satisfies it. */
export interface TreeCursorLike {
  readonly nodeType: string;
  readonly nodeIsNamed: boolean;
  readonly nodeIsMissing: boolean;
  readonly currentFieldName: string | null;
  readonly currentDepth: number;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startPosition: { readonly row: number; readonly column: number };
  readonly endPosition: { readonly row: number; readonly column: number };
  readonly nodeText: string;
  readonly currentNode: TreeNodeLike;
  gotoFirstChild(): boolean;
  gotoNextSibling(): boolean;
  gotoParent(): boolean;
}

/** What a walk reports back; the worker turns it into per-file diagnostics. */
export interface WalkOutcome {
  /** Nodes visited so far (all walks of the file together). */
  visited: number;
  /** True when a subtree below the depth cap was skipped. */
  depthExceeded: boolean;
  /** True when the work budget stopped a walk. */
  workExceeded: boolean;
  /** True when `shouldStop` ended a walk (the request deadline); the outline is then incomplete. */
  stopped: boolean;
}

/** Bounds of every walk over one file. A language support passes the same object to each walk it starts. */
export interface WalkLimits {
  /** Deepest node depth that is entered; deeper subtrees are skipped. */
  readonly maxDepth: number;
  /** Most nodes all walks of the file may visit; a walk stops when the budget is spent. */
  readonly maxWork: number;
  /** Asked every few thousand visited nodes; a walk that is told to stop ends and every later walk ends at once. */
  readonly shouldStop?: () => boolean;
  readonly outcome: WalkOutcome;
}

/** Support for one language: the grammar, the V8 flags of its process and the outline extraction. */
export interface LanguageSupport {
  readonly language: TreeSitterLanguage;
  /** Evidence analyzer id and `worker.analyzerId`: `java-worker`, `kotlin-worker` or `php-worker`. */
  readonly analyzerId: string;
  /** File name of the grammar inside the assets directory, for example `tree-sitter-java.wasm`. */
  readonly grammarFile: string;
  /** V8 flags the host puts on the command line of this language's process (every language caps the young generation with `--max-semi-space-size`; Kotlin also `--liftoff-only`). */
  readonly v8Flags: readonly string[];
  /** Separator between namespace segments: `.` for Java and Kotlin, `\` for PHP. */
  readonly separator: "." | "\\";
  /** True when a call to an unknown function in a namespace falls back to the global namespace (PHP). */
  readonly globalFunctionFallback?: boolean;
  /** `capabilities.routeDetection` of the response. */
  readonly routeDetection: string;
  /** `unsupportedConstructs` of the response; never guessed, pinned by tests. */
  readonly unsupportedConstructs: readonly string[];
  /**
   * Extracts the outline of one parsed file with iterative walks (never recursion, never
   * `node.children` on deep trees). `root` is a cursor on the root node. Every walk goes through
   * `walkPreOrder` with `limits`, so the depth cap and the work budget apply.
   */
  outline(root: TreeCursorLike, file: SourceFile, limits: WalkLimits): OutlineFile;
  /**
   * Optional. Called once per request, after every file is outlined and before the facts are resolved, for what depends on other files of the request (a PHP routes file takes the
   * prefix of the file that loads it). Returns the outlines to resolve: the same array when nothing changed, otherwise the changed outlines replace the ones given (same paths). It
   * runs inside the request deadline and pays the work budget as the other request-wide passes do; when either is spent it ends where it is and what it did not place stays unknown
   * (no fact is made of it). `context.incomplete` says that files were withheld, skipped or not read: a conclusion that rests on the absence of a file is never verified then.
   */
  finish?(outlines: OutlineFile[], context: FinishContext): OutlineFile[];
}

/** What the `finish` step of a language support is told about the request. */
export interface FinishContext {
  /** The same value that the resolvers get: the request misses files (see `ResolverSettings.incomplete`). */
  readonly incomplete: boolean;
  /** The request deadline; the step looks at `expired` now and then. */
  readonly deadline: { readonly expired: boolean };
  /** The work budget of the request: the step charges what grows with the number of files or loads, and stops when `charge` answers false. */
  readonly budget: { charge(steps?: number): boolean; readonly spent: boolean };
}
