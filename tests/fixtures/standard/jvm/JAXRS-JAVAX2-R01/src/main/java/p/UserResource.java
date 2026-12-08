package p;
import javax.ws.rs.*;
import javax.ws.rs.core.MediaType;

public class UserResource implements UserApi {
  @Override
  public String get(@PathParam("id") String id) { return id; }

  @Override
  @Produces(MediaType.APPLICATION_JSON)
  public String list(int page) { return ""; }

  @Override
  public void delete(String id) { }
}
