package p;
import jakarta.ws.rs.*;

public class S {
  @GET public String list() { return ""; }
  @GET @Path("/{id}") public String get() { return ""; }
}
