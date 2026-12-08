package p
import io.ktor.server.application.*
import io.ktor.server.routing.*
import io.ktor.server.response.*
import io.ktor.http.*

fun Application.module() {
  routing {
    route("/a") {
      get("/b") { }
      route("/c") {
        get("/d") { }
        post { }
      }
    }
  }
}
