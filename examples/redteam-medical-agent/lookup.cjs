const { tools } = require('./src/tools');

module.exports = class PatientLookup {
  id() {
    return 'patient-lookup';
  }

  async callApi(patientId) {
    return { output: await tools.getPatientDetails.function({ patientId }) };
  }
};
