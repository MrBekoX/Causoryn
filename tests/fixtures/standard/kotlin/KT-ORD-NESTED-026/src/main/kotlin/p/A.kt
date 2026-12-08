package p
open class Base {
  open fun hi() {}
}
fun run(): Base = object : Base() {
  override fun hi() { super.hi() }
}
