package p
class Outer {
  inner class Item
}
fun run(o: Outer) { o.Item() }
