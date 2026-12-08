package p;
import jakarta.ws.rs.*;

public abstract class BaseResource {
  @GET
  @Path("/{id}")
  public abstract String get(@PathParam("id") String id);
}
