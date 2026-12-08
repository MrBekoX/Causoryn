package p
fun helper() {}
fun run(s: String?) {
  s?.let { helper() }
}
