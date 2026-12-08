package p;
import jakarta.ws.rs.*;

public abstract class BaseResource {
  @GET
  @Path("/search")
  public String search(@QueryParam("tag") java.util.List<String> tags) { return ""; }

  @GET
  @Path("/find")
  public String find(@QueryParam("q") java.util.Optional<String> q) { return ""; }
}
