package p
interface Greeter {
  fun hi()
}
class Impl : Greeter {
  override fun hi() {}
}
fun run(g: Greeter) { g.hi() }
