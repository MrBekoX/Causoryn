package p
interface I {
  fun hi()
}
class Impl : I {
  override fun hi() {}
}
class D(b: I) : I by b
fun run(d: D) { d.hi() }
