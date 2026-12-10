package p
class Box<T>(val v: T) {
  fun get() = v
}
fun run(b: Box<String>) { b.get() }
