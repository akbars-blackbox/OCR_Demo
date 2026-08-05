import os
import sys

# The service is imported as a package from the project root, the same way
# uvicorn imports it.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
