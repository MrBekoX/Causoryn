package p
inline fun twice(f: () -> Unit) { f(); f() }
fun helper() {}
fun run() { twice { helper() } }
