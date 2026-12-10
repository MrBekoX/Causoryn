package p
sealed class S
class A : S() {
  fun foo() {}
}
fun run(s: S) {
  if (s is A) s.foo()
}
