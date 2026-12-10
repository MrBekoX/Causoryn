package p;
import jakarta.ws.rs.*;

@Path("/users")
public class Users extends BaseResource {
  @Override
  public String get(@PathParam("id") String id) { return id; }
}
