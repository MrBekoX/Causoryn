package p
import io.ktor.server.application.*
import io.ktor.server.routing.*
import io.ktor.server.response.*
import io.ktor.http.*

fun Application.module() {
  routing {
    get("/users/{id}") { }
    get("/opt/{id?}") { }
    get("/any/*") { }
    get("/tail/{path...}") { }
  }
}
