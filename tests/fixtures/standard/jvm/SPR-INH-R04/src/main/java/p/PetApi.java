package p;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

public interface PetApi {
  @RequestMapping(method = RequestMethod.GET, value = "/pet/findByStatus", produces = { "application/json" })
  default ResponseEntity<java.util.List<String>> findPetsByStatus(@RequestParam(value = "status", required = true) java.util.List<String> status) {
    return ResponseEntity.ok().build();
  }

  @RequestMapping(method = RequestMethod.GET, value = "/pet/{petId}", produces = { "application/json" })
  default ResponseEntity<String> getPetById(@PathVariable("petId") Long petId) {
    return ResponseEntity.ok().build();
  }
}
