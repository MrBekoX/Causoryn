package p
class Box {
  companion object Factory {
    fun make() = Box()
  }
}
fun run() { Box.make(); Box.Factory.make() }
