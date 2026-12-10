package p
abstract class Base(val n: Int)
class Sub : Base(1) {
  fun again() = Sub()
}
