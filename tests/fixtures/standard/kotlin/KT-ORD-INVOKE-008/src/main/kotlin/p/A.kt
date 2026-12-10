package p
class Adder {
  operator fun invoke(x: Int) = x
}
fun add(x: Int) = x
class C {
  val add = Adder()
  fun go() { add(1) }
}
