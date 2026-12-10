package p
import io.ktor.server.application.*
import io.ktor.server.routing.*
import io.ktor.server.response.*
import io.ktor.http.*

fun Application.module() {
  routing {
    listOf("a", "b").forEach { name ->
      get("/$name") { }
    }
  }
}
