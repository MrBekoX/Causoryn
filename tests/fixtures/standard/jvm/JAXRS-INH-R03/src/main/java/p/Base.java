package p;
import jakarta.ws.rs.*;
public abstract class Base {
  @GET @Path("/a")
  public abstract String a();
}
