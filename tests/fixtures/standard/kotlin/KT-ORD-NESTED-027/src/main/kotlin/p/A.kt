package p
abstract class Shape {
  abstract fun area(): Int
}
fun run(s: Shape) { s.area() }
