package p
fun foo() {}
class C {
  object foo {
    operator fun invoke() {}
  }
  fun go() { foo() }
}
