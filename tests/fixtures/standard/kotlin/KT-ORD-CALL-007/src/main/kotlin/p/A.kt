package p
class V(val n: Int) {
  operator fun plus(o: V) = V(n + o.n)
}
fun run(a: V, b: V) = a + b
