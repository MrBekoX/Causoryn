package p
fun hi() {}
interface I {
  fun hi()
}
class D(i: I) : I by i {
  fun go() { hi() }
}
