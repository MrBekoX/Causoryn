package p;
import jakarta.ws.rs.*;

@Path("/items")
public class R {
  @GET @Path("/{id}") public String get() { return ""; }
  @PUT @Path("/{id}") public void put() { }
  @DELETE @Path("/{id}") public void delete() { }
}
