package p
import io.ktor.server.application.*
import io.ktor.server.routing.*
import io.ktor.server.response.*
import io.ktor.http.*

fun Route.items() {
  get("/items") { }
  post("/items") { }
}

fun Application.module() {
  routing {
    route("/api") {
      items()
    }
  }
}
