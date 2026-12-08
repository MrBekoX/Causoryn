package p;
import javax.ws.rs.*;
import javax.ws.rs.core.MediaType;

@Path("/users")
public interface UserApi {
  @GET
  @Path("/{id}")
  String get(@PathParam("id") String id);

  @GET
  String list(@QueryParam("page") int page);

  @DELETE
  @Path("/{id}")
  void delete(@PathParam("id") String id);
}
