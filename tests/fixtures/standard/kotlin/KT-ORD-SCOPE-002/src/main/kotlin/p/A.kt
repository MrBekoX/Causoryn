package p
fun helper() {}
fun a() {
  fun helper() {}
  helper()
}
fun b() { helper() }
