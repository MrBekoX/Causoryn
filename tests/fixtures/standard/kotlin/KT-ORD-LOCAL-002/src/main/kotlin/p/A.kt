package p
fun inner() {}
fun run() {
  fun inner() {}
  inner()
}
