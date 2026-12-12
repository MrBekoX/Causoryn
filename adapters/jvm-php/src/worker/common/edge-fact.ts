/**
 * Small builders the resolvers share: an `ast-span` edge fact for a source position, and the
 * rationale text of an edge. Names that come from source text pass through `boundedName`.
 */
import type { Ambiguity, EdgeFact, EdgeKind, NodeRef, Resolution } from "../facts.js";
import { boundedName } from "../names.js";
import type { OutlineFile } from "../types.js";
import { BUDGET_REASON, type WorkBudget } from "./work-budget.js";

/** Why a resolution is capped when the request is known to miss files. */
export const INCOMPLETE_REASON = "the request is incomplete; a closer declaration may be in a file that was not analyzed";

/** Why a resolution is capped when a supertype of the type that holds the call is not proven to be the nearest declaration. */
export const OPEN_CHAIN_REASON =
  "a supertype outside the request, or one bound through a wildcard import in an incomplete request, may declare the name nearer";

/** Why a member that is not declared by the receiver type itself is capped when another declaration of the name is visible. */
export const SEVERAL_REASON = "several declarations of this name are visible; overriding is not modelled";

/** Why a PHP member is capped when a trait adaptation (`insteadof`, `as`) applies in the supertype graph of the receiver. */
export const ADAPTATION_REASON = "a trait adaptation (insteadof/as) applies";

/** Why a Kotlin member that a farther receiver provides is capped when an extension of the name may apply to a nearer receiver. */
export const EXTENSION_REASON =
  "an extension function of this name may bind the call on a nearer receiver; extension resolution is not modelled";

/** Why a member that a farther receiver provides is capped when every nearer receiver inherits a member of the name from Object or Any. */
export const IMPLICIT_MEMBER_REASON = "every nearer receiver inherits a member of this name from Object or Any, which binds first";

/** Why a Kotlin call is capped when a local function, parameter or variable of its name is in scope. */
export const LOCAL_REASON = "a local function, parameter or variable of this name is in scope and binds the call first; local declarations are not graph nodes";

/** Why a Kotlin call of an object, of a class that declares no constructor taking arguments, or of a class whose companion object may take them is capped: it may go through an invoke operator or another callable. */
export const INVOKE_CALL_REASON =
  "the name is an object, a class with no constructor that takes these arguments, or a class whose companion object, or an extension on it, may declare an invoke operator that takes them, so the call may go through an invoke operator (of the object or of the companion object) or through another callable of that name";

/**
 * Why a Kotlin call `name(args)` of a function is capped when a classifier of that name is in scope: its constructor, or the invoke operator of the object, is a callable of the same
 * name that a nearer scope, or the same scope, may bind first (Kotlin specification, Overload resolution, Call without an explicit receiver). The case of the name does not matter.
 */
export const CLASSIFIER_RIVAL_REASON =
  "a classifier of this name (a class, an object or a type alias) is in scope, and its constructor or invoke operator is a callable of the same name that may bind the call before the function";

/** Why a Java call that names a type is capped inside the body of an anonymous class: its supertypes may declare a member type of that name. */
export const ANONYMOUS_TYPE_REASON =
  "the call is inside the body of an anonymous class, and a supertype of that class that is outside the request or declares a member type of the name written may hide the type found (the member types of a supertype are in scope in the body)";

/** Why a Kotlin call is capped when it names an argument or gives type arguments that the declaration found does not take. */
export const CALL_SHAPE_REASON =
  "the call names an argument or gives type arguments that the declaration found does not take, so another declaration of the name (an overload, an extension or an invoke operator) may be the one it binds";

/** Why a Kotlin call on a name that is written like a type is capped when a value of that name may bind first: a property of an enclosing type, of a supertype or of the package, an enum entry, a catch parameter, or a member of the receiver of a lambda or of an object expression. */
export const VALUE_RECEIVER_REASON =
  "a value of the name written before the dot may bind first (a property of an enclosing type, of a supertype, of a companion object or of the package, an entry of an enclosing enum class, or a member of the receiver of a lambda or of an object expression), and a value binds before a type of that name, so the receiver may be that value";

/** Why a Java call on a name that is written like a type is capped when a field of that name may be in scope. */
export const FIELD_RECEIVER_REASON =
  "a field of the name written before the dot may be in scope (one the class inherits, an interface constant, an enum constant, or one a static import brings in), and a variable obscures a type of that name, so the receiver may be that field";

/** Why a Kotlin call with an explicit receiver is capped when a local extension function, or a local value, of its name is in scope. */
export const LOCAL_EXTENSION_REASON =
  "a local extension function, or a local value of an extension function type, of this name is in scope and may bind the call on the receiver when no member takes the arguments (a call with no argument binds the local value in Kotlin 2.x and the member in Kotlin 1.9); local declarations are not graph nodes";

/**
 * Why a call is capped when its file, or a declaration of its name, was not read completely: a bound of the reader cut it, the parser could not read its header, or the text may be
 * read differently by the language (an escape that changes its tokens).
 */
export const UNREADABLE_REASON =
  "the file that holds the call, or a declaration of this name, was not read completely (a bound of the reader cut it, the parser could not read its header, or the text holds an escape that changes its tokens), so the call may bind another declaration than the one found";

/** Why a Kotlin call is capped when a property of its name may bind it through `invoke`. */
export const PROPERTY_REASON = "a property of this name may bind the call through invoke; properties are not graph nodes";

/**
 * Why a call is capped when its receiver type has a member of the name and argument count that no declaration shows (an enum method,
 * a record accessor, a method of Object or Any) and a declaration found overloads it or implements it.
 */
export const IMPLICIT_DECLARATION_REASON =
  "the type has a member of this name and argument count that its declaration does not show (an enum method, a record accessor, or a method of Object or Any), so the declaration found may be an overload of it or the one it implements, and the call may select either";

/** Why a Kotlin call is capped when the receiver of the extension that holds it is not a type declared in the request. */
export const RECEIVER_REASON =
  "the receiver of an extension is not a type declared in the request, so its members and its extensions may bind the name before this declaration";

/** Why a Kotlin internal declaration is capped when its module cannot be told and another declaration could bind the call instead. */
export const INTERNAL_REASON =
  "an internal declaration may belong to another module and be invisible here, and another declaration of this name could then bind the call";

/** Why a Kotlin call is capped when the source set of the declaration cannot be compared with the caller's and another declaration could bind the call instead. */
export const SOURCE_SET_REASON =
  "the declaration may belong to a source set or a module that the compilation of the caller does not see (the layout of the paths does not tell), and another declaration of this name could then bind the call";

/** Why a call or a supertype is capped when a type name may be hidden by a member type that a supertype outside the request declares. */
export const TYPE_NAME_REASON =
  "a supertype of an enclosing class lies outside the request and may declare a member type of this name, which would hide the type found";

/** Why a call is capped when another import of the same rung has a target, or a supertype of it, that the request does not declare. */
export const UNSEEN_IMPORT_REASON = "an import whose target, or one of whose supertypes, is outside the request may supply this name";

/** Why a call is capped when it sits in a part of the file that the parser could not read. */
export const DAMAGED_REASON = "the call is in a part of the file that the parser could not read, so the declaration that holds it may be missing or misplaced";

/** Why a call inside a PHP closure is capped: the closure may be bound to another object or class scope. */
export const CLOSURE_REASON = "the call is inside a closure, whose $this and class scope may be rebound with Closure::bind, bindTo or call";

/** Why a PHP call to a member through `self::`, `static::` or `$this->` is capped inside a trait: the class that uses the trait may declare the member itself. */
export const TRAIT_MEMBER_REASON =
  "the call is inside a trait, whose methods run in the class scope of the class that uses it; a member of that class overrides the member of the trait (manual, Traits, Precedence), so the member found may not be the one that runs";

/** Why a PHP edge to a function or class declared at run time (inside an if, a function body or a guard, or in a file that is included only under a condition) is capped: it exists only when that code runs and no other declaration of the name exists. */
export const CONDITIONAL_REASON =
  "the declaration is made only when the code around it runs (inside an if, a function body, a function_exists/class_exists guard, or after a return or throw of its file), or its file is included only under a condition, or the request checks whether the name exists, and an internal, vendor or earlier declaration of the name may bind the call instead";

/** Why a route to a class that is declared under a condition is not sure: the class of that name that was declared first handles it (the router makes the controller by its name when the route runs); a route to a method that the class inherits is capped the same way when a class or trait on the way to the declaring class is conditional. */
export const CONDITIONAL_HANDLER_REASON =
  "the class that handles the route, or a parent class or trait that it gets the handler from, is declared only when other code runs (inside a condition, or in a file that is included only under a condition), and a class of the same name that was declared first handles it instead";

/** Why a PHP call that names a type is capped inside a trait: the class scope of a trait method is the class that uses the trait. */
export const TRAIT_SCOPE_REASON =
  "the call is inside a trait, whose methods run in the class scope of the class that uses it, which may differ from the class that declares the private member";

/** Why a Kotlin call is capped when it sits in a declaration with a context receiver, in a local or anonymous extension function, or in a class declared in an extension function or in the accessor of an extension property: the receiver is not read. */
export const HIDDEN_RECEIVER_REASON =
  "the call is inside a declaration whose receiver the worker does not read (a context receiver, a local or anonymous extension function, or a class declared in an extension function or in the accessor of an extension property), and that receiver may bind the name before the enclosing type";

/** Why a PHP call that names a class and a non-static method is capped when the `$this` of the code that makes it is not told. */
export const THIS_OBJECT_REASON =
  "the code that makes the call runs with a $this that its declaration does not tell (a closure that can be rebound, a method of a trait, an anonymous class with a supertype outside the request), and PHP accepts a non-static method called with :: only when $this is an instance of the named class";

/** Why a Java `TypeName.super.m()` call is capped: it is not checked against the class that holds it, and it does not reach the static methods of `TypeName` itself. */
export const QUALIFIED_SUPER_REASON =
  "a qualified super call (TypeName.super.m()) reaches a method of the superclass of the class TypeName, or of the interface TypeName (JLS 15.12.1); which one is not checked against the class that holds the call, and overriding and the choice among overloads are not modelled";

/** Why a PHP call that no accessible method matches goes to a magic method. */
export const MAGIC_REASON = "a magic __call/__callStatic may receive the call";

/** Why a call on an overridable method is capped when a subtype in the request overrides it. */
export const VIRTUAL_DISPATCH_REASON =
  "a subtype in the request overrides this method, so dynamic dispatch may run the overriding declaration instead";

/** Where an edge is justified in the source. */
export interface SourcePosition {
  readonly file: OutlineFile;
  readonly startLine: number;
  readonly endLine: number;
}

/** `KIND: from -> to (resolution; detail).` with both names bounded. */
export function rationaleOf(kind: EdgeKind, from: NodeRef, to: NodeRef, resolution: Resolution, detail: string): string {
  return `${kind}: ${boundedName(from.qualifiedName)} -> ${boundedName(to.qualifiedName)} (${resolution}; ${detail}).`;
}

/** An edge fact whose evidence is the source span `position`. */
export function edgeFact(
  kind: EdgeKind,
  from: NodeRef,
  to: NodeRef,
  resolution: Resolution,
  position: SourcePosition,
  detail: string,
  options: { readonly ambiguity?: Ambiguity; readonly evidenceKind?: "ast-span" | "route-attribute" } = {},
): EdgeFact {
  return {
    kind,
    from,
    to,
    resolution,
    evidenceKind: options.evidenceKind ?? "ast-span",
    path: position.file.path,
    sourceHash: position.file.hash,
    startLine: position.startLine,
    endLine: Math.max(position.startLine, position.endLine),
    rationale: rationaleOf(kind, from, to, resolution, detail),
    ...(options.ambiguity === undefined ? {} : { ambiguity: options.ambiguity }),
  };
}

/** The UnknownExternal node a name outside the request is given. */
export function externalRef(name: string): NodeRef {
  return { kind: "UnknownExternal", qualifiedName: boundedName(name) };
}

/** Why a Kotlin or Java call that a doubt keeps from being proven is `heuristic`, by the doubt (see `boundByDoubt` in `resolve-calls.ts`). */
export const DOUBT_REASONS = {
  several: SEVERAL_REASON,
  open: OPEN_CHAIN_REASON,
  adapted: ADAPTATION_REASON,
  extension: EXTENSION_REASON,
  implicit: IMPLICIT_MEMBER_REASON,
  implicitDeclaration: IMPLICIT_DECLARATION_REASON,
  local: LOCAL_REASON,
  localExtension: LOCAL_EXTENSION_REASON,
  valueReceiver: VALUE_RECEIVER_REASON,
  fieldReceiver: FIELD_RECEIVER_REASON,
  callShape: CALL_SHAPE_REASON,
  conditional: CONDITIONAL_REASON,
  invoke: INVOKE_CALL_REASON,
  anonymousType: ANONYMOUS_TYPE_REASON,
  property: PROPERTY_REASON,
  receiver: RECEIVER_REASON,
  internal: INTERNAL_REASON,
  sourceSet: SOURCE_SET_REASON,
  typeName: TYPE_NAME_REASON,
  classifier: CLASSIFIER_RIVAL_REASON,
  thisObject: THIS_OBJECT_REASON,
  unseen: UNSEEN_IMPORT_REASON,
  virtualDispatch: VIRTUAL_DISPATCH_REASON,
} as const;

/**
 * The guard the facts builder applies to every edge it records (see `ResponseBuilder.setEdgeGuard`): once the work budget is spent, an edge that would be `verified` is
 * recorded as `heuristic` with the budget reason, whatever its kind, because the lookups that led to it may have been cut. The budget never recovers, so an edge computed
 * after the cut is recorded after it too. A CONTAINS edge is a fact of the declarations and is not looked up.
 */
export function budgetGuard(budget: WorkBudget): (fact: EdgeFact) => EdgeFact {
  return (fact) => {
    if (!budget.spent || fact.resolution !== "verified" || fact.kind === "CONTAINS") return fact;
    return {
      ...fact,
      resolution: "heuristic",
      rationale: fact.rationale.replace(" (verified; ", " (heuristic; "),
      ambiguity: { candidates: [boundedName(fact.to.qualifiedName)], reason: BUDGET_REASON },
    };
  };
}
