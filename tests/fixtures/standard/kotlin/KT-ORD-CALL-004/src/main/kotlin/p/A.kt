package p
class B {
  fun c() {}
}
class A {
  fun b() = B()
}
fun run(a: A) { a.b().c() }
