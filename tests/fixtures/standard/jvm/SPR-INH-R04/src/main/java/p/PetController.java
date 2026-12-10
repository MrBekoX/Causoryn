package p;
import java.util.List;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
public class PetController implements PetApi {
  @Override
  public ResponseEntity<List<String>> findPetsByStatus(List<String> status) {
    return ResponseEntity.ok(status);
  }

  @Override
  public ResponseEntity<String> getPetById(Long petId) {
    return ResponseEntity.ok("");
  }
}
