package p;
import jakarta.ws.rs.*;
import jakarta.ws.rs.core.MediaType;

public class UserResource implements UserApi {
  @Override
  public String get(@PathParam("id") String id) { return id; }

  @Override
  @Produces(MediaType.APPLICATION_JSON)
  public String list(int page) { return ""; }

  @Override
  public void delete(String id) { }
}
