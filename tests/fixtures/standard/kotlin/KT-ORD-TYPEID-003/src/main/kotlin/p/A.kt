package p
open class A
class B : A()
class C {
  fun take(a: A) {}
  fun take(b: B) {}
  fun go() { take(B()) }
}
