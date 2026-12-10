package p;
import jakarta.ws.rs.*;

public interface UserApi extends BaseApi {
  @GET
  @Path("/{id}")
  String get(@PathParam("id") String id);
}
