package p
class Outer {
  class Item
  fun make() = Item()
}
fun run() { Outer.Item() }
