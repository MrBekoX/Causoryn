namespace Pm
{
    public partial class Entity
    {
        public void Save() { OnSaving(); Persist(); }
        partial void OnSaving();
        private void Persist() { }
    }
}
